/**
 * Portuguese VAT (IVA) rules for order charges.
 *
 * Prices are quoted to guests VAT-inclusive, so VAT never changes what is
 * charged: it is carved out of each gross amount and stored as its own figure
 * next to the municipal tourist tax.
 *
 * - Lodging (Alojamento Local) and the fees billed with it (cleaning, linen,
 *   service fees, etc.) use the reduced rate of 6% (Código do IVA, Lista I,
 *   verba 2.17). Every listing is on the mainland North Coast, so the
 *   Azores/Madeira rates never apply.
 * - Discounts on a stay reduce the taxable base, so they carry negative VAT at
 *   the same rate.
 * - The municipal tourist tax (Taxa Municipal Turística) is a municipal levy
 *   outside the scope of IVA: no VAT is added or carved out of it.
 * - Activities are priced by the tour provider; no VAT rule is applied to them
 *   here (their charges keep whatever tax the provider quote carries).
 */

/** Reduced IVA rate for lodging on mainland Portugal, in basis points. */
export const ACCOMMODATION_VAT_RATE_BASIS_POINTS = 600;

/**
 * VAT rate, in basis points, for an order charge, or `null` when the charge is
 * outside the scope of VAT (municipal tax) or no VAT rule applies (activities).
 */
export function chargeVatRateBasisPoints(
	itemType: string,
	chargeKind: string,
): number | null {
	if (itemType !== "accommodation") {
		return null;
	}
	switch (chargeKind) {
		case "accommodation":
		case "discount":
		case "fee":
			return ACCOMMODATION_VAT_RATE_BASIS_POINTS;
		default:
			return null;
	}
}

/**
 * VAT contained in a VAT-inclusive gross amount, rounded to the nearest minor
 * unit. The sign follows the gross amount, so a discount yields negative VAT.
 */
export function inclusiveVatMinor(
	grossMinor: number,
	rateBasisPoints: number,
): number {
	if (grossMinor === 0 || rateBasisPoints <= 0) {
		return 0;
	}
	const absolute = Math.abs(grossMinor);
	const net = Math.round((absolute * 10_000) / (10_000 + rateBasisPoints));
	const vat = absolute - net;
	return grossMinor < 0 && vat !== 0 ? -vat : vat;
}

interface VatChargeLike {
	kind: string;
	taxMinor: number;
}

/**
 * Total VAT across an item's charge rows. Municipal tax rows (`kind === "tax"`)
 * hold the tourist tax in `taxMinor`, not VAT, so they are excluded.
 */
export function sumChargeVatMinor(charges: readonly VatChargeLike[]): number {
	return charges.reduce(
		(sum, charge) => (charge.kind === "tax" ? sum : sum + charge.taxMinor),
		0,
	);
}
