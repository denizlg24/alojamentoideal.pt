import type {
	AccommodationQuoteFeeSnapshot,
	ActivityBookingAnswerSnapshot,
	ActivityParticipantSnapshot,
	AppliedDiscountSnapshot,
	CommerceCatalogSnapshot,
} from "@workspace/db";
import { feeLineNetMinor } from "./money";
import type {
	DraftOrderContactInput,
	ListingDisplaySnapshot,
	NormalizedAccommodationQuoteSnapshot,
	NormalizedActivityQuoteSnapshot,
} from "./types";
import {
	chargeVatRateBasisPoints,
	compareProviderVat,
	inclusiveVatMinor,
	type ProviderVatCheck,
	sumChargeVatMinor,
} from "./vat";

export interface DraftOrderItemSource {
	cartItemId: string;
	position: number;
	quote: NormalizedAccommodationQuoteSnapshot;
	snapshot: ListingDisplaySnapshot;
	stripeConnectedAccountId?: string | null;
}

export interface DraftOrderRows {
	charges: DraftOrderChargeRow[];
	contact: DraftOrderContactInput;
	detail: DraftAccommodationDetailRow;
	item: DraftOrderItemRow;
}

export interface DraftOrderItemRow {
	catalogSnapshot: ListingDisplaySnapshot;
	currency: string;
	discountMinor: number;
	imageUrlSnapshot: string | null;
	position: number;
	quantity: number;
	sourceCartItemId: string;
	status: "draft";
	subtotalMinor: number;
	/** Municipal tourist tax on top of the stay. */
	taxMinor: number;
	titleSnapshot: string;
	totalMinor: number;
	type: "accommodation";
	/** VAT (IVA) included in `totalMinor`, summed from the charge rows. */
	vatMinor: number;
}

export interface DraftAccommodationDetailRow {
	adults: number;
	checkIn: string;
	checkOut: string;
	children: number;
	externalAccountId: string;
	guests: number;
	hostifyListingId: string;
	infants: number;
	nights: number;
	pets: number;
	propertyTimezone: string;
	provider: string;
	stripeConnectedAccountId: string | null;
}

export interface DraftOrderChargeRow {
	grossMinor: number;
	kind: string;
	name: string;
	netMinor: number;
	position: number;
	providerChargeId: string | null;
	quantity: string;
	rawPayload: Record<string, unknown> | null;
	taxMinor: number;
	taxRateBasisPoints: number | null;
	unitNetMinor: number;
}

export function buildDraftOrderRows(
	source: DraftOrderItemSource,
	contact: DraftOrderContactInput,
): DraftOrderRows {
	const quote = source.quote;
	const charges = quote.feeLines.map((line, index) =>
		toDraftChargeRow(line, index + 1),
	);

	return {
		charges,
		contact,
		detail: {
			adults: quote.adults,
			checkIn: quote.checkIn,
			checkOut: quote.checkOut,
			children: quote.children,
			externalAccountId: quote.externalAccountId,
			guests: quote.guests,
			hostifyListingId: quote.listingExternalId,
			infants: quote.infants,
			nights: quote.nights,
			pets: quote.pets,
			propertyTimezone: source.snapshot.propertyTimezone,
			provider: quote.provider,
			stripeConnectedAccountId: source.stripeConnectedAccountId ?? null,
		},
		item: {
			catalogSnapshot: source.snapshot,
			currency: quote.currency,
			discountMinor: 0,
			imageUrlSnapshot: source.snapshot.imageUrl,
			position: source.position,
			quantity: 1,
			sourceCartItemId: source.cartItemId,
			status: "draft",
			subtotalMinor: quote.subtotalMinor,
			taxMinor: quote.taxMinor,
			titleSnapshot: source.snapshot.title,
			totalMinor: quote.totalMinor,
			type: "accommodation",
			vatMinor: sumChargeVatMinor(charges),
		},
	};
}

export function generatePublicOrderReference(now = new Date()): string {
	const year = now.getUTCFullYear();
	const suffix = crypto
		.randomUUID()
		.replace(/-/g, "")
		.slice(0, 8)
		.toUpperCase();
	return `AI-${year}-${suffix}`;
}

function toDraftChargeRow(
	line: AccommodationQuoteFeeSnapshot,
	position: number,
): DraftOrderChargeRow {
	const kind = chargeKind(line);
	const { netMinor, taxMinor, taxRateBasisPoints, vatCheck } =
		accommodationChargeTax(line, kind);
	const quantity = line.quantity ?? 1;

	return {
		grossMinor: line.totalMinor,
		kind,
		name: line.name,
		netMinor,
		position,
		providerChargeId: null,
		quantity: quantity.toFixed(2),
		rawPayload: vatCheck
			? { ...chargeRawPayload(line), vatCheck }
			: chargeRawPayload(line),
		taxMinor,
		taxRateBasisPoints,
		unitNetMinor: Math.round(netMinor / Math.max(quantity, 1)),
	};
}

/**
 * Splits one stay charge into net and tax. Municipal tax rows keep the whole
 * charge as tax (outside VAT scope). A provider-supplied inclusive tax is kept
 * as-is but compared with the statutory IVA figure (`vatCheck` in the raw
 * payload); otherwise the statutory rate is carved out of the VAT-inclusive
 * gross (see `./vat`). Negative lines carry negative VAT, like discounts.
 */
function accommodationChargeTax(
	line: AccommodationQuoteFeeSnapshot,
	kind: string,
): {
	netMinor: number;
	taxMinor: number;
	taxRateBasisPoints: number | null;
	vatCheck: ProviderVatCheck | null;
} {
	const rate = chargeVatRateBasisPoints("accommodation", kind, line.type);
	const providerTaxMinor = line.inclusiveTaxMinor ?? 0;
	if (kind === "tax" || rate === null || providerTaxMinor > 0) {
		const isTaxLine = kind === "tax";
		return {
			netMinor: feeLineNetMinor(line, isTaxLine),
			taxMinor: isTaxLine ? line.totalMinor : providerTaxMinor,
			taxRateBasisPoints: null,
			vatCheck:
				!isTaxLine && rate !== null
					? compareProviderVat(line.totalMinor, providerTaxMinor, rate)
					: null,
		};
	}

	const vatMinor = inclusiveVatMinor(line.totalMinor, rate);
	return {
		netMinor: line.totalMinor - vatMinor,
		taxMinor: vatMinor,
		taxRateBasisPoints: rate,
		vatCheck: null,
	};
}

function chargeRawPayload(
	line: AccommodationQuoteFeeSnapshot,
): Record<string, unknown> {
	return {
		...(line.providerPayload ?? {}),
		feeSubtype: line.type,
		type: line.type,
	};
}

/**
 * VAT rate a coupon on a stay carries: the rate of the stay's base-price rows
 * when they share one statutory rate. Returns null when the stay kept a
 * provider-supplied inclusive tax (rate unknown), so the discount does not
 * mix a statutory 6% with the provider's figure.
 */
export function stayDiscountVatRateBasisPoints(
	charges: readonly DraftOrderChargeRow[],
): number | null {
	const rates = charges
		.filter((charge) => charge.kind === "accommodation")
		.map((charge) => charge.taxRateBasisPoints);
	const first = rates[0] ?? null;
	return first !== null && rates.every((rate) => rate === first) ? first : null;
}

/**
 * Final charge rows and VAT of one stay order item: the quote's rows plus the
 * coupon allocation, if any. VAT follows what is actually charged, so the
 * coupon's negative VAT is netted out of the stay's VAT (never below zero).
 */
export function buildAccommodationItemCharges(
	rows: DraftOrderRows,
	discount: AppliedDiscountSnapshot | null,
	itemDiscountMinor: number,
): { charges: DraftOrderChargeRow[]; vatMinor: number } {
	const charges =
		discount && itemDiscountMinor > 0
			? [
					...rows.charges,
					buildDiscountChargeRow(
						discount,
						itemDiscountMinor,
						rows.charges.length + 1,
						stayDiscountVatRateBasisPoints(rows.charges),
					),
				]
			: rows.charges;
	return { charges, vatMinor: Math.max(0, sumChargeVatMinor(charges)) };
}

/**
 * Builds the negative charge row recording a coupon's allocation to one order
 * item. References the Stripe coupon via `providerChargeId`. The municipal tax
 * is untouched; on a stay the discount lowers the VAT-inclusive price, so it
 * carries negative VAT at `vatRateBasisPoints` (omit for no VAT).
 */
export function buildDiscountChargeRow(
	discount: AppliedDiscountSnapshot,
	amountMinor: number,
	position: number,
	vatRateBasisPoints: number | null = null,
): DraftOrderChargeRow {
	const grossMinor = -Math.abs(amountMinor);
	const taxMinor =
		vatRateBasisPoints === null
			? 0
			: inclusiveVatMinor(grossMinor, vatRateBasisPoints);
	const netMinor = grossMinor - taxMinor;
	const label = discount.promotionCode ?? discount.couponId;

	return {
		grossMinor,
		kind: "discount",
		name: `Promotion ${label}`,
		netMinor,
		position,
		providerChargeId: discount.couponId,
		quantity: "1.00",
		rawPayload: {
			couponId: discount.couponId,
			promotionCode: discount.promotionCode,
			source: discount.source,
			type: discount.type,
		},
		taxMinor,
		taxRateBasisPoints: vatRateBasisPoints,
		unitNetMinor: netMinor,
	};
}

/**
 * Splits an order-level discount across items in proportion to each item's
 * discountable base (zero for items outside the coupon's scope), assigning the
 * rounding remainder to the last item with a base so the parts sum back to
 * exactly `totalDiscountMinor` and ineligible items never receive any.
 */
export function allocateDiscountByBase(
	bases: number[],
	totalDiscountMinor: number,
): number[] {
	const allocations = bases.map(() => 0);
	const totalBase = bases.reduce((sum, base) => sum + base, 0);
	if (totalDiscountMinor <= 0 || totalBase <= 0) {
		return allocations;
	}

	let lastEligible = bases.length - 1;
	while ((bases[lastEligible] ?? 0) <= 0) {
		lastEligible -= 1;
	}
	let allocated = 0;
	for (let index = 0; index < lastEligible; index += 1) {
		const share = Math.floor(
			(totalDiscountMinor * (bases[index] ?? 0)) / totalBase,
		);
		allocations[index] = share;
		allocated += share;
	}
	allocations[lastEligible] = totalDiscountMinor - allocated;

	return allocations;
}

/**
 * Charge kind for a provider fee line. A negative non-tax line (a credit or a
 * provider discount under another `fee_type`) is stored as a discount: only
 * discount rows may be negative (order_item_charges_signed_amounts_check), and
 * like a discount it carries negative VAT. Its raw subtype stays in the
 * payload.
 */
function chargeKind(line: AccommodationQuoteFeeSnapshot): string {
	if (line.isBasePrice) {
		return "accommodation";
	}
	if (line.type === "tax") {
		return "tax";
	}
	if (line.type === "discount" || line.totalMinor < 0) {
		return "discount";
	}
	return "fee";
}

export interface DraftActivityItemSource {
	cartItemId: string;
	position: number;
	quote: NormalizedActivityQuoteSnapshot;
	snapshot: CommerceCatalogSnapshot;
}

export interface DraftActivityDetailRow {
	activityDate: string;
	answers: ActivityBookingAnswerSnapshot[];
	bokunActivityId: string;
	externalAccountId: string;
	participants: ActivityParticipantSnapshot[];
	provider: string;
	rateId: string | null;
	startTimeId: string | null;
	totalParticipants: number;
}

export interface DraftActivityItemRow {
	catalogSnapshot: CommerceCatalogSnapshot;
	currency: string;
	discountMinor: number;
	imageUrlSnapshot: string | null;
	position: number;
	quantity: number;
	sourceCartItemId: string;
	status: "draft";
	subtotalMinor: number;
	taxMinor: number;
	titleSnapshot: string;
	totalMinor: number;
	type: "activity";
}

export interface DraftActivityOrderRows {
	charges: DraftOrderChargeRow[];
	contact: DraftOrderContactInput;
	detail: DraftActivityDetailRow;
	item: DraftActivityItemRow;
}

/**
 * Maps a normalized activity quote to the rows that persist an activity order
 * item. An activity is a single priced line (no per-fee breakdown like a stay),
 * so `charges` is one `activity` row carrying the participant total; tax is
 * whatever the provider price already includes.
 */
export function buildActivityDraftOrderRows(
	source: DraftActivityItemSource,
	contact: DraftOrderContactInput,
): DraftActivityOrderRows {
	const quote = source.quote;
	const netMinor = Math.max(0, quote.totalMinor - quote.taxMinor);
	const participantCount = Math.max(quote.totalParticipants, 1);

	return {
		charges: [
			{
				grossMinor: quote.totalMinor,
				kind: "activity",
				name: source.snapshot.title,
				netMinor,
				position: 1,
				providerChargeId: null,
				quantity: quote.totalParticipants.toFixed(2),
				rawPayload: {
					participants: quote.participants,
					rateId: quote.rateId,
					startTimeId: quote.startTimeId,
				},
				taxMinor: quote.taxMinor,
				taxRateBasisPoints: null,
				unitNetMinor: Math.round(netMinor / participantCount),
			},
		],
		contact,
		detail: {
			activityDate: quote.activityDate,
			answers: quote.answers,
			bokunActivityId: quote.bokunActivityId,
			externalAccountId: quote.externalAccountId,
			participants: quote.participants,
			provider: quote.provider,
			rateId: quote.rateId,
			startTimeId: quote.startTimeId,
			totalParticipants: quote.totalParticipants,
		},
		item: {
			catalogSnapshot: source.snapshot,
			currency: quote.currency,
			discountMinor: 0,
			imageUrlSnapshot: source.snapshot.imageUrl ?? null,
			position: source.position,
			quantity: 1,
			sourceCartItemId: source.cartItemId,
			status: "draft",
			subtotalMinor: quote.subtotalMinor,
			taxMinor: quote.taxMinor,
			titleSnapshot: source.snapshot.title,
			totalMinor: quote.totalMinor,
			type: "activity",
		},
	};
}
