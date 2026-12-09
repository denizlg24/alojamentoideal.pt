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
 *   no VAT is carved out of it. It is the VAT of the stay's 6% rows, so it is
 *   split over them (see `allocateProviderVatMinor`) rather than added on top
 *   of the VAT already carved out of them.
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

/**
 * Spreads the total of an item's provider VAT rows (see `isVatCharge`) over
 * its VAT-bearing rows, in proportion to their gross. A row is eligible when
 * `rateBasisPoints[i]` is positive and its gross is positive (discounts and
 * exempt rows never carry provider VAT). Shares are whole minor units: each
 * row gets the floor of its share and the leftover cents go to the rows with
 * the largest remainders, so the shares always add up to the VAT rows' total.
 *
 * Hostify reports VAT either inside each line or, for some listings, as one
 * extra line covering every 6% line of the stay (lodging and the fees billed
 * with it). Hostkit applies the VAT itself per line, so the provider VAT row
 * is never a line of its own: each 6% line absorbs its share and is priced at
 * the net of (gross + share). The order's VAT figure uses the same split (see
 * {@link sumChargeVatMinor}), so it equals the VAT on the invoice.
 *
 * `unplacedMinor` is the VAT rows' total when no row is eligible: there is no
 * line to carry it, so the invoice would total less than what was charged.
 */
export function allocateProviderVatMinor(
	grossMinors: readonly number[],
	rateBasisPoints: readonly (number | null)[],
	vatRowsMinor: number,
): { sharesMinor: number[]; unplacedMinor: number } {
	const sharesMinor = grossMinors.map(() => 0);
	const eligible = grossMinors
		.map((gross, index) => ({ gross, index }))
		.filter(
			({ gross, index }) => gross > 0 && (rateBasisPoints[index] ?? 0) > 0,
		);
	const base = eligible.reduce((sum, row) => sum + row.gross, 0);
	if (vatRowsMinor === 0) {
		return { sharesMinor, unplacedMinor: 0 };
	}
	if (base === 0) {
		return { sharesMinor, unplacedMinor: vatRowsMinor };
	}

	const sign = vatRowsMinor < 0 ? -1 : 1;
	const total = Math.abs(vatRowsMinor);
	const remainders = eligible.map(({ gross, index }) => {
		const exact = (total * gross) / base;
		const floor = Math.floor(exact);
		sharesMinor[index] = floor;
		return { index, remainder: exact - floor };
	});
	let leftover = total - sharesMinor.reduce((sum, share) => sum + share, 0);
	remainders.sort((a, b) => b.remainder - a.remainder || a.index - b.index);
	for (const { index } of remainders) {
		if (leftover <= 0) break;
		sharesMinor[index] = (sharesMinor[index] ?? 0) + 1;
		leftover -= 1;
	}
	return {
		sharesMinor: sharesMinor.map((share) => (share === 0 ? 0 : sign * share)),
		unplacedMinor: 0,
	};
}

interface VatChargeLike {
	feeSubtype?: string | null;
	grossMinor: number;
	kind: string;
	name: string;
	rawPayload?: Record<string, unknown> | null;
	taxMinor: number;
	taxRateBasisPoints?: number | null;
}

/**
 * Total VAT across an item's charge rows, equal to the VAT Hostkit puts on
 * the invoice for them. Municipal tax rows (`kind === "tax"`) hold the
 * tourist tax in `taxMinor`, not VAT, so they are excluded.
 *
 * Without a provider VAT row (see `isVatCharge`) this is the VAT carved out of
 * each row. With one, the stay's prices are net and the VAT row is their VAT:
 * the row is split over the 6% rows ({@link allocateProviderVatMinor}) and
 * each of those counts the VAT carved out of (gross + share), as the invoice
 * line does, instead of adding the whole row on top of an already carved-out
 * stay VAT. A VAT row with no 6% row to carry it counts as VAT in full.
 */
export function sumChargeVatMinor(charges: readonly VatChargeLike[]): number {
	const isVatRow = charges.map((charge) =>
		isVatCharge({
			feeSubtype:
				charge.feeSubtype !== undefined
					? charge.feeSubtype
					: feeSubtypeFromRawPayload(charge.rawPayload),
			kind: charge.kind,
			name: charge.name,
		}),
	);
	const vatRowsMinor = charges.reduce(
		(sum, charge, index) => (isVatRow[index] ? sum + charge.grossMinor : sum),
		0,
	);
	const rates = charges.map((charge, index) =>
		isVatRow[index] || charge.kind === "tax"
			? null
			: (charge.taxRateBasisPoints ?? null),
	);
	const { sharesMinor, unplacedMinor } = allocateProviderVatMinor(
		charges.map((charge) => charge.grossMinor),
		rates,
		vatRowsMinor,
	);

	return charges.reduce((sum, charge, index) => {
		if (isVatRow[index] || charge.kind === "tax") {
			return sum;
		}
		const share = sharesMinor[index] ?? 0;
		const rate = rates[index] ?? 0;
		return share !== 0
			? sum + inclusiveVatMinor(charge.grossMinor + share, rate)
			: sum + charge.taxMinor;
	}, unplacedMinor);
}
