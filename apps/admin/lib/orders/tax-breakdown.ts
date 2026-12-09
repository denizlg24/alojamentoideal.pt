import {
	isVatCharge,
	type OrderDetailCharge,
	type OrderDetailItem,
	type OrderDetailPricing,
	sumChargeVatMinor,
} from "@workspace/core/commerce";

/**
 * Where a stored figure and the figure rebuilt from the charge rows disagree.
 * The breakdown never overwrites stored data; it shows the charge-derived
 * figure and lists the gap so an operator can see it.
 */
export interface TaxBreakdownMismatch {
	computedMinor: number;
	field: "municipalTax" | "total" | "vat";
	storedMinor: number;
}

/**
 * Operator-facing split of what the guest was charged:
 *
 *   accommodation (VAT included) = accommodation net + VAT
 *   total = accommodation + municipal tax + other + adjustments
 *
 * VAT (IVA) is informational: it sits inside the accommodation price and is
 * never added on top. The municipal tax (Taxa Municipal Turística) is outside
 * the scope of VAT and is charged on top of the stay.
 */
export interface TaxBreakdown {
	/** Accommodation price with VAT included (total minus municipal tax). */
	accommodationMinor: number;
	/** Accommodation price without VAT. */
	accommodationNetMinor: number;
	/** Order total minus the items' totals (order-level adjustments). */
	adjustmentsMinor: number;
	currency: string;
	mismatches: TaxBreakdownMismatch[];
	municipalTaxMinor: number;
	/** Non-accommodation items (activities), municipal tax excluded. */
	otherMinor: number;
	/** What the guest was charged, as stored. */
	totalMinor: number;
	/** VAT included in `accommodationMinor`. */
	vatMinor: number;
	/** Single VAT rate of the accommodation, or null when mixed or unknown. */
	vatRateBasisPoints: number | null;
}

type BreakdownItem = Pick<OrderDetailItem, "charges" | "pricing" | "type">;

function isVatRow(charge: OrderDetailCharge): boolean {
	return isVatCharge({
		feeSubtype: charge.feeSubtype,
		kind: charge.kind,
		name: charge.name,
	});
}

function chargesVatRate(charges: readonly OrderDetailCharge[]): number | null {
	const rates = new Set(
		charges
			.filter((charge) => !isVatRow(charge) && charge.kind !== "tax")
			.map((charge) => charge.taxRateBasisPoints)
			.filter((rate): rate is number => rate !== null && rate > 0),
	);
	return rates.size === 1 ? ([...rates][0] ?? null) : null;
}

function mismatch(
	field: TaxBreakdownMismatch["field"],
	storedMinor: number,
	computedMinor: number,
): TaxBreakdownMismatch[] {
	return storedMinor === computedMinor
		? []
		: [{ computedMinor, field, storedMinor }];
}

/**
 * Breakdown of one order item, or null when the item has no pricing (member
 * viewers). For an accommodation with charge rows, the municipal tax is the
 * sum of its tourist tax rows (a provider VAT row is not municipal tax) and
 * the VAT is the figure Hostkit puts on the invoice ({@link sumChargeVatMinor}:
 * a provider VAT row is split over the 6% rows, never counted twice). Without
 * charge rows the stored item figures are used as they are.
 *
 * The accommodation figure is the stored item total minus the charge-row
 * municipal tax, while VAT comes from the charge rows. When the stored total
 * and the charge rows disagree, net + VAT no longer follows the 6% rate; that
 * case is always reported as a "total" mismatch so it is never silent.
 */
export function itemTaxBreakdown(item: BreakdownItem): TaxBreakdown | null {
	const pricing = item.pricing;
	if (!pricing) {
		return null;
	}
	const base = {
		adjustmentsMinor: 0,
		currency: pricing.currency,
		totalMinor: pricing.totalMinor,
	};

	if (item.type !== "accommodation") {
		return {
			...base,
			accommodationMinor: 0,
			accommodationNetMinor: 0,
			mismatches: [],
			municipalTaxMinor: pricing.taxMinor,
			otherMinor: pricing.totalMinor - pricing.taxMinor,
			vatMinor: 0,
			vatRateBasisPoints: null,
		};
	}

	const charges = item.charges ?? [];
	if (charges.length === 0) {
		const accommodationMinor = pricing.totalMinor - pricing.taxMinor;
		return {
			...base,
			accommodationMinor,
			accommodationNetMinor: accommodationMinor - pricing.vatMinor,
			mismatches: [],
			municipalTaxMinor: pricing.taxMinor,
			otherMinor: 0,
			vatMinor: pricing.vatMinor,
			vatRateBasisPoints: null,
		};
	}

	const municipalTaxMinor = charges
		.filter((charge) => charge.kind === "tax" && !isVatRow(charge))
		.reduce((sum, charge) => sum + charge.grossMinor, 0);
	const vatMinor = Math.max(0, sumChargeVatMinor(charges));
	const chargesTotalMinor = charges.reduce(
		(sum, charge) => sum + charge.grossMinor,
		0,
	);
	const accommodationMinor = pricing.totalMinor - municipalTaxMinor;

	return {
		...base,
		accommodationMinor,
		accommodationNetMinor: accommodationMinor - vatMinor,
		mismatches: [
			...mismatch("total", pricing.totalMinor, chargesTotalMinor),
			...mismatch("municipalTax", pricing.taxMinor, municipalTaxMinor),
			...mismatch("vat", pricing.vatMinor, vatMinor),
		],
		municipalTaxMinor,
		otherMinor: 0,
		vatMinor,
		vatRateBasisPoints: chargesVatRate(charges),
	};
}

/**
 * Order-level breakdown: the sum of the items' breakdowns against the stored
 * order total. Stored order VAT and municipal tax that disagree with the
 * items are reported as mismatches, not corrected.
 */
export function orderTaxBreakdown(
	pricing: OrderDetailPricing,
	items: readonly BreakdownItem[],
): TaxBreakdown {
	const parts = items
		.map(itemTaxBreakdown)
		.filter((part): part is TaxBreakdown => part !== null);
	const sum = (pick: (part: TaxBreakdown) => number) =>
		parts.reduce((total, part) => total + pick(part), 0);

	const municipalTaxMinor = sum((part) => part.municipalTaxMinor);
	const vatMinor = sum((part) => part.vatMinor);
	const rates = new Set(
		parts
			.filter((part) => part.vatMinor !== 0)
			.map((part) => part.vatRateBasisPoints),
	);

	return {
		accommodationMinor: sum((part) => part.accommodationMinor),
		accommodationNetMinor: sum((part) => part.accommodationNetMinor),
		adjustmentsMinor: pricing.totalMinor - sum((part) => part.totalMinor),
		currency: pricing.currency,
		mismatches: [
			...mismatch("municipalTax", pricing.taxMinor, municipalTaxMinor),
			...mismatch("vat", pricing.vatMinor, vatMinor),
		],
		municipalTaxMinor,
		otherMinor: sum((part) => part.otherMinor),
		totalMinor: pricing.totalMinor,
		vatMinor,
		vatRateBasisPoints: rates.size === 1 ? ([...rates][0] ?? null) : null,
	};
}

/** "6%" for 600 basis points; trailing zeros dropped ("6.5%" for 650). */
export function formatVatRate(rateBasisPoints: number): string {
	return `${rateBasisPoints / 100}%`;
}
