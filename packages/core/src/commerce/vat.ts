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
 * - A provider line that is VAT itself (`vat`/`iva` fee subtype, or a Hostify
 *   `tax` line named VAT/IVA, see `isVatCharge`) is tax, not a taxable fee:
 *   no VAT is carved out of it, and its whole amount counts as VAT.
 * - Activities are priced by the tour provider; no VAT rule is applied to them
 *   here (their charges keep whatever tax the provider quote carries).
 */

import {
	feeSubtypeFromRawPayload,
	isMunicipalTaxFeeSubtype,
	isVatCharge,
	isVatFeeSubtype,
} from "./fee-subtypes";

/** Reduced IVA rate for lodging on mainland Portugal, in basis points. */
export const ACCOMMODATION_VAT_RATE_BASIS_POINTS = 600;

/**
 * VAT rate, in basis points, for an order charge, or `null` when the charge is
 * outside the scope of VAT (municipal tax, including `fee` rows whose subtype
 * is the tourist tax, and `fee`/`discount` rows that are VAT itself) or no VAT rule
 * applies (activities).
 */
export function chargeVatRateBasisPoints(
	itemType: string,
	chargeKind: string,
	feeSubtype: string | null = null,
): number | null {
	if (itemType !== "accommodation") {
		return null;
	}
	switch (chargeKind) {
		case "accommodation":
			return ACCOMMODATION_VAT_RATE_BASIS_POINTS;
		case "discount":
			return isVatFeeSubtype(feeSubtype)
				? null
				: ACCOMMODATION_VAT_RATE_BASIS_POINTS;
		case "fee":
			return isMunicipalTaxFeeSubtype(feeSubtype) || isVatFeeSubtype(feeSubtype)
				? null
				: ACCOMMODATION_VAT_RATE_BASIS_POINTS;
		default:
			return null;
	}
}

/**
 * VAT-inclusive gross rebuilt from a net amount the way Hostkit totals an
 * invoice line: `round(net * (1 + rate))`, half away from zero.
 */
export function vatInclusiveGrossMinor(
	netMinor: number,
	rateBasisPoints: number,
): number {
	const absolute = Math.round(
		(Math.abs(netMinor) * (10_000 + rateBasisPoints)) / 10_000,
	);
	return netMinor < 0 && absolute !== 0 ? -absolute : absolute;
}

/**
 * Net amount (VAT excluded) of a VAT-inclusive gross. Picks the net that
 * rebuilds exactly the gross under {@link vatInclusiveGrossMinor}, so an
 * invoice line priced at this net totals what the guest paid. About 1 in 18
 * cent amounts has no such net at 6% (`round(net * 1.06)` skips it); those
 * fall back to the nearest net, and invoice issuance absorbs the cent (see
 * `reconcileInvoiceLinesTotal`). The sign follows the gross.
 */
export function inclusiveNetMinor(
	grossMinor: number,
	rateBasisPoints: number,
): number {
	if (grossMinor === 0 || rateBasisPoints <= 0) {
		return grossMinor;
	}
	const absolute = Math.abs(grossMinor);
	const nearest = Math.round((absolute * 10_000) / (10_000 + rateBasisPoints));
	// Any round-tripping net lies within one cent of the nearest one.
	let net = nearest;
	for (const candidate of [nearest, nearest - 1, nearest + 1]) {
		if (vatInclusiveGrossMinor(candidate, rateBasisPoints) === absolute) {
			net = candidate;
			break;
		}
	}
	return grossMinor < 0 && net !== 0 ? -net : net;
}

/**
 * VAT contained in a VAT-inclusive gross amount: the gross minus its
 * {@link inclusiveNetMinor}. The sign follows the gross amount, so a discount
 * or a negative fee yields negative VAT.
 */
export function inclusiveVatMinor(
	grossMinor: number,
	rateBasisPoints: number,
): number {
	if (grossMinor === 0 || rateBasisPoints <= 0) {
		return 0;
	}
	return grossMinor - inclusiveNetMinor(grossMinor, rateBasisPoints);
}

/**
 * Largest gap, in minor units, tolerated between a provider-reported inclusive
 * tax and the statutory figure before the charge is flagged as a mismatch.
 */
export const PROVIDER_VAT_TOLERANCE_MINOR = 1;

export interface ProviderVatCheck {
	matches: boolean;
	providerVatMinor: number;
	statutoryVatMinor: number;
}

/**
 * Compares a provider-reported inclusive tax (Hostify `inclusive_tax`) with
 * the statutory VAT for the same gross, so a disagreement between the two
 * sources is recorded instead of one silently overriding the other.
 */
export function compareProviderVat(
	grossMinor: number,
	providerVatMinor: number,
	rateBasisPoints: number,
): ProviderVatCheck {
	const statutoryVatMinor = inclusiveVatMinor(grossMinor, rateBasisPoints);
	return {
		matches:
			Math.abs(providerVatMinor - statutoryVatMinor) <=
			PROVIDER_VAT_TOLERANCE_MINOR,
		providerVatMinor,
		statutoryVatMinor,
	};
}

interface VatChargeLike {
	feeSubtype?: string | null;
	grossMinor: number;
	kind: string;
	name: string;
	rawPayload?: Record<string, unknown> | null;
	taxMinor: number;
}

/**
 * Total VAT across an item's charge rows. A row that is VAT itself (see
 * `isVatCharge`) counts with its whole gross, so the order's VAT figure
 * matches the IVA line on the invoice. Other municipal tax rows
 * (`kind === "tax"`) hold the tourist tax in `taxMinor`, not VAT, so they are
 * excluded.
 */
export function sumChargeVatMinor(charges: readonly VatChargeLike[]): number {
	return charges.reduce((sum, charge) => {
		const feeSubtype =
			charge.feeSubtype !== undefined
				? charge.feeSubtype
				: feeSubtypeFromRawPayload(charge.rawPayload);
		if (isVatCharge({ feeSubtype, kind: charge.kind, name: charge.name })) {
			return sum + charge.grossMinor;
		}
		return charge.kind === "tax" ? sum : sum + charge.taxMinor;
	}, 0);
}
