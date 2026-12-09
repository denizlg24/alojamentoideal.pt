import {
	isMunicipalTaxFeeSubtype,
	isVatCharge,
	normalizeFeeSubtype,
} from "../commerce/fee-subtypes";
import { allocateProviderVatMinor, inclusiveNetMinor } from "../commerce/vat";
import { countryAlpha3 } from "../compliance/country-codes";
import type { HostkitAddInvoiceLineInput } from "../integrations/hostkit";

/**
 * Portuguese invoicing constants. AL is the certified product id for local
 * lodging (Alojamento Local), TMT the municipal tourist tax; both follow the
 * legacy app's Hostkit account setup. There is deliberately no VAT (IVA)
 * product: Hostkit applies VAT itself on each line from its `vat` rate, so VAT
 * is never sent as a line of its own. `999999990` is the statutory customer id
 * for a final consumer without a VAT number.
 */
export const FINAL_CONSUMER_CUSTOMER_ID = "999999990";
export const MUNICIPAL_TAX_PRODUCT_ID = "TMT";
const VAT_EXEMPTION_REASON_CODE = "M99";

export interface InvoiceChargeRow {
	feeSubtype: string | null;
	grossMinor: number;
	kind: string;
	name: string;
	netMinor: number;
	taxMinor: number;
	taxRateBasisPoints: number | null;
}

export interface InvoiceCustomerInput {
	billingCity: string | null;
	billingCountry: string | null;
	billingLine1: string | null;
	billingLine2: string | null;
	billingPostalCode: string | null;
	companyName: string | null;
	isCompany: boolean;
	name: string;
	taxNumber: string | null;
}

export interface ResolvedInvoiceCustomer {
	address?: string;
	city?: string;
	/** ISO alpha-3, as required by Hostkit. */
	country: string;
	cp?: string;
	customerId: string;
	name: string;
}

export type ResolveCustomerResult =
	| { kind: "ok"; customer: ResolvedInvoiceCustomer }
	| { kind: "unresolved_country" };

/**
 * Maps our billing contact snapshot to the Hostkit invoice recipient. The
 * country is mandatory on the fiscal document, so an unmappable billing
 * country blocks issuance instead of guessing.
 */
export function resolveInvoiceCustomer(
	input: InvoiceCustomerInput,
): ResolveCustomerResult {
	const country = countryAlpha3(input.billingCountry);
	if (!country) {
		return { kind: "unresolved_country" };
	}

	const taxNumber = input.taxNumber?.trim() || null;
	const name =
		input.isCompany && input.companyName?.trim()
			? input.companyName.trim()
			: input.name.trim();
	const address = [input.billingLine1?.trim(), input.billingLine2?.trim()]
		.filter((part): part is string => Boolean(part))
		.join(" ");

	return {
		customer: {
			address: address || undefined,
			city: input.billingCity?.trim() || undefined,
			country,
			cp: input.billingPostalCode?.trim() || undefined,
			customerId: taxNumber ?? FINAL_CONSUMER_CUSTOMER_ID,
			name,
		},
		kind: "ok",
	};
}

/**
 * True for a charge row that is VAT (IVA) itself: a provider line whose fee
 * subtype is `vat`/`iva`, or a Hostify `tax` row named as VAT (Hostify has no
 * VAT fee type, so a VAT fee arrives as `fee_type: "tax"`). See
 * {@link isVatCharge}. Such a row is never sent to Hostkit as a line (see
 * {@link buildChargeInvoiceLines}).
 */
export function isVatChargeRow(charge: InvoiceChargeRow): boolean {
	return isVatCharge(charge);
}

/**
 * Certified product mapping for order charge rows, mirroring the legacy
 * Hostkit account catalogue: AL for the stay, TMT for tourist tax (an `I`
 * line), CF for cleaning, SAL for service-type fees, EXTRAS otherwise. VAT
 * rows have no product: they are folded into the 6% lines instead.
 */
function chargeProduct(charge: InvoiceChargeRow): {
	productId: string;
	type: "I" | "P" | "S";
} {
	switch (charge.kind) {
		case "accommodation":
			return { productId: "AL", type: "S" };
		case "tax":
			return { productId: MUNICIPAL_TAX_PRODUCT_ID, type: "I" };
		case "discount":
			return { productId: "EXTRAS", type: "S" };
		default:
			break;
	}

	if (charge.kind === "fee") {
		if (isMunicipalTaxFeeSubtype(charge.feeSubtype)) {
			return { productId: MUNICIPAL_TAX_PRODUCT_ID, type: "I" };
		}
		switch (normalizeFeeSubtype(charge.feeSubtype)) {
			case "cleaning":
			case "cleaning_fee":
				return { productId: "CF", type: "S" };
			case "breakfast":
			case "breakfast_fee":
				return { productId: "PA", type: "P" };
			case "administrative":
			case "administrative_fee":
			case "booking_fee":
			case "guest_registration":
			case "guest_registration_fee":
			case "hoa":
			case "hoa_fee":
			case "management":
			case "management_fee":
			case "service":
			case "service_fee":
				return { productId: "SAL", type: "S" };
			default:
				break;
		}
	}

	return { productId: "EXTRAS", type: "S" };
}

/** Formats a minor-unit amount as the decimal string Hostkit expects. */
export function minorToDecimalString(minor: number): string {
	if (!Number.isFinite(minor) || !Number.isInteger(minor)) {
		throw new RangeError(`amount must be an integer of minor units: ${minor}`);
	}
	const sign = minor < 0 ? "-" : "";
	const absolute = Math.abs(minor);
	const euros = Math.floor(absolute / 100);
	const cents = String(absolute % 100).padStart(2, "0");
	return `${sign}${euros}.${cents}`;
}

/**
 * Whole-percent VAT rate for a charge row: the persisted basis points when
 * present, otherwise derived from the tax/net amounts.
 */
export function chargeVatPercent(charge: InvoiceChargeRow): number {
	if (charge.taxRateBasisPoints !== null) {
		return Math.round(charge.taxRateBasisPoints / 100);
	}
	if (charge.netMinor !== 0 && charge.taxMinor > 0) {
		return Math.round((charge.taxMinor / Math.abs(charge.netMinor)) * 100);
	}
	return 0;
}

export type InvoiceLineDraft = Omit<
	HostkitAddInvoiceLineInput,
	"id" | "invoicingNif" | "series"
>;

/**
 * Maps one order charge row to a Hostkit invoice line. Quantities collapse to
 * 1 with the full net amount as the price so the document total matches the
 * charged total exactly (no per-unit rounding drift). Discount rows become
 * negative lines, keeping the invoice equal to what the customer paid.
 */
export function buildInvoiceLine(charge: InvoiceChargeRow): InvoiceLineDraft {
	const { productId, type } = chargeProduct(charge);
	const vat = chargeVatPercent(charge);
	// Explicit tax rows (for example the municipal tourist tax) are persisted
	// with the whole charge in taxMinor/grossMinor and a zero netMinor. On the
	// fiscal document they are an exempt TMT product, so their unit price is the
	// gross charge. Ordinary VAT-bearing rows continue to use their net amount.
	const lineAmountMinor =
		charge.kind === "tax" ? charge.grossMinor : charge.netMinor;
	return {
		customDescription: charge.name,
		discount: 0,
		price: minorToDecimalString(lineAmountMinor),
		productId,
		quantity: 1,
		reasonCode: vat === 0 ? VAT_EXEMPTION_REASON_CODE : undefined,
		type,
		vat,
	};
}

/**
 * Invoice lines for an item's charge rows, reconciled to what the guest paid.
 *
 * A provider VAT (IVA) row (see {@link isVatChargeRow}) is never sent as a
 * line: Hostkit applies the 6% VAT itself on each line from its `vat` rate,
 * so a separate VAT line would put the VAT on the document twice. The VAT
 * row's amount is part of what the guest paid, so it is split over the 6%
 * lines (stay, cleaning and other fees billed with the stay) in proportion to
 * their gross (see `allocateProviderVatMinor`). Each of those lines is priced
 * at the net of (gross + share), and Hostkit's own VAT on it covers the share.
 * When no 6% line can carry the VAT row it is left out of the lines; see
 * {@link unplacedVatRowsMinor}, which the automatic issuance path checks.
 *
 * Each line is priced at its net and Hostkit adds VAT back per line, so a
 * gross with no exact 6% net (see `inclusiveNetMinor`) would leave the
 * document a cent off. Only that rounding drift is absorbed: the search is
 * limited to a couple of cents so a real mismatch in the charge rows is never
 * hidden.
 */
export function buildChargeInvoiceLines(
	charges: readonly InvoiceChargeRow[],
): InvoiceLineDraft[] {
	const { lineCharges, sharesMinor, unplacedMinor, vatRowsMinor } =
		splitVatRows(charges);
	const lines = lineCharges.map((charge, index) => {
		const line = buildInvoiceLine(charge);
		const share = sharesMinor[index] ?? 0;
		return share === 0
			? line
			: {
					...line,
					price: minorToDecimalString(
						inclusiveNetMinor(charge.grossMinor + share, line.vat * 100),
					),
				};
	});

	const grossTotalMinor =
		lineCharges.reduce((sum, charge) => sum + charge.grossMinor, 0) +
		vatRowsMinor -
		unplacedMinor;
	return reconcileInvoiceLinesTotal(
		lines,
		grossTotalMinor,
		CHARGE_LINE_ROUNDING_TOLERANCE_MINOR,
	);
}

/**
 * Amount of an item's provider VAT rows that no invoice line can carry (no 6%
 * line to fold it into), so {@link buildChargeInvoiceLines} leaves it out and
 * the document would total less than what the guest paid. Zero otherwise.
 */
export function unplacedVatRowsMinor(
	charges: readonly InvoiceChargeRow[],
): number {
	return splitVatRows(charges).unplacedMinor;
}

function splitVatRows(charges: readonly InvoiceChargeRow[]): {
	lineCharges: InvoiceChargeRow[];
	sharesMinor: number[];
	unplacedMinor: number;
	vatRowsMinor: number;
} {
	const lineCharges = charges.filter((charge) => !isVatChargeRow(charge));
	const vatRowsMinor = charges
		.filter(isVatChargeRow)
		.reduce((sum, charge) => sum + charge.grossMinor, 0);
	const { sharesMinor, unplacedMinor } = allocateProviderVatMinor(
		lineCharges.map((charge) => charge.grossMinor),
		lineCharges.map((charge) =>
			charge.kind === "tax" ? null : chargeVatPercent(charge) * 100,
		),
		vatRowsMinor,
	);
	return { lineCharges, sharesMinor, unplacedMinor, vatRowsMinor };
}

const CHARGE_LINE_ROUNDING_TOLERANCE_MINOR = 2;

/**
 * Nudges one line's price so the lines total `targetMinor` as Hostkit computes
 * it ({@link editableInvoiceLinesTotalMinor}). Lines are tried last to first;
 * VAT can make some totals unreachable on a given line, in which case the next
 * one is tried, and the closest total is kept if none reaches the target.
 */
export function reconcileInvoiceLinesTotal(
	lines: InvoiceLineDraft[],
	targetMinor: number,
	maxOffsetMinor = 200,
): InvoiceLineDraft[] {
	const totalOf = (candidate: InvoiceLineDraft[]) =>
		editableInvoiceLinesTotalMinor(candidate.map(toEditableInvoiceLine));
	let best = lines;
	let bestDistance = Math.abs(totalOf(lines) - targetMinor);
	if (bestDistance === 0) return lines;

	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const baseMinor = Math.round(Number(lines[index]?.price ?? 0) * 100);
		if (baseMinor === 0) continue;
		for (let step = 1; step <= maxOffsetMinor; step += 1) {
			for (const offset of [-step, step]) {
				const candidate = lines.map((line, lineIndex) =>
					lineIndex === index
						? { ...line, price: minorToDecimalString(baseMinor + offset) }
						: line,
				);
				const distance = Math.abs(totalOf(candidate) - targetMinor);
				if (distance === 0) return candidate;
				if (distance < bestDistance) {
					best = candidate;
					bestDistance = distance;
				}
			}
		}
	}
	return best;
}

/** Charge rows worth a line on the document (zero-value rows add noise). */
export function invoiceableCharges(
	charges: readonly InvoiceChargeRow[],
): InvoiceChargeRow[] {
	return charges.filter(
		(charge) => charge.netMinor !== 0 || charge.taxMinor !== 0,
	);
}

/**
 * A fully operator-editable invoice line. Mirrors {@link InvoiceLineDraft} but
 * keeps `price` a string (form input) and `type`/`reasonCode` always present so
 * the semi-manual invoicing form can round-trip a row without losing fields.
 */
export interface EditableInvoiceLine {
	customDescription?: string | null;
	/** Whole-percent line discount. */
	discount: number;
	/** Unit price in euros, decimal string (e.g. "120.00"). */
	price: string;
	productId: string;
	/** Human product label used when no custom line description is provided. */
	productLabel?: string | null;
	quantity: number;
	reasonCode: string | null;
	type: "I" | "P" | "S";
	/** Whole-percent VAT rate. */
	vat: number;
}

/** Operator-editable invoice recipient (country as ISO alpha-2, resolved to alpha-3 on issue). */
export interface InvoiceCustomerDraft {
	address: string | null;
	city: string | null;
	country: string;
	name: string;
	postalCode: string | null;
	/** Portuguese NIF / tax number; empty issues to the final-consumer id. */
	taxNumber: string | null;
}

/** Prefills an editable line from an auto-built charge line. */
export function toEditableInvoiceLine(
	draft: InvoiceLineDraft,
): EditableInvoiceLine {
	return {
		customDescription: draft.customDescription,
		discount: draft.discount,
		price:
			typeof draft.price === "number" ? draft.price.toString() : draft.price,
		productId: draft.productId,
		productLabel: null,
		quantity: draft.quantity,
		reasonCode: draft.reasonCode ?? null,
		type: draft.type ?? "S",
		vat: draft.vat,
	};
}

/**
 * Maps an operator-edited line back to a Hostkit line draft. A zero-VAT line
 * must carry an exemption reason code; we default to M99 when the operator
 * leaves it blank so Hostkit never rejects the line.
 */
export function editableInvoiceLineToDraft(
	line: EditableInvoiceLine,
): InvoiceLineDraft {
	const reason = line.reasonCode?.trim() || null;
	const customDescription =
		line.customDescription?.trim() ||
		line.productLabel?.trim() ||
		line.productId.trim();
	return {
		customDescription,
		discount: line.discount,
		price: line.price,
		productId: line.productId,
		quantity: line.quantity,
		reasonCode:
			line.vat === 0
				? (reason ?? VAT_EXEMPTION_REASON_CODE)
				: (reason ?? undefined),
		type: line.type,
		vat: line.vat,
	};
}

/**
 * Estimated gross total (minor units) of an edited line set, for the local
 * `order_invoices` record. Hostkit remains the authoritative document total;
 * this only drives the admin display.
 */
export function editableInvoiceLinesTotalMinor(
	lines: readonly EditableInvoiceLine[],
): number {
	let total = 0;
	for (const line of lines) {
		const unitMinor = Math.round(Number(line.price) * 100);
		if (!Number.isFinite(unitMinor)) {
			continue;
		}
		const net = Math.round(
			(unitMinor * line.quantity * (100 - line.discount)) / 100,
		);
		total += Math.round((net * (100 + line.vat)) / 100);
	}
	return total;
}

/** Prefills the editable recipient block from the order's billing contact. */
export function buildInvoiceCustomerDraft(
	input: InvoiceCustomerInput,
): InvoiceCustomerDraft {
	const name =
		input.isCompany && input.companyName?.trim()
			? input.companyName.trim()
			: input.name.trim();
	const address = [input.billingLine1?.trim(), input.billingLine2?.trim()]
		.filter((part): part is string => Boolean(part))
		.join(" ");
	return {
		address: address || null,
		city: input.billingCity?.trim() || null,
		country: input.billingCountry?.trim() || "",
		name,
		postalCode: input.billingPostalCode?.trim() || null,
		taxNumber: input.taxNumber?.trim() || null,
	};
}

/**
 * Resolves an operator-edited recipient to the Hostkit customer shape. Like
 * {@link resolveInvoiceCustomer}, an unmappable country blocks issuance rather
 * than guessing.
 */
export function resolveDraftInvoiceCustomer(
	draft: InvoiceCustomerDraft,
): ResolveCustomerResult {
	const country = countryAlpha3(draft.country);
	if (!country) {
		return { kind: "unresolved_country" };
	}
	return {
		customer: {
			address: draft.address?.trim() || undefined,
			city: draft.city?.trim() || undefined,
			country,
			cp: draft.postalCode?.trim() || undefined,
			customerId: draft.taxNumber?.trim() || FINAL_CONSUMER_CUSTOMER_ID,
			name: draft.name.trim(),
		},
		kind: "ok",
	};
}
