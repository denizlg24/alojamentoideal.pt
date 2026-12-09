/**
 * Classification of provider fee subtypes (Hostify `fee_type`), shared by the
 * VAT rules and the Hostkit invoice product mapping so both agree on which
 * fee rows are the municipal tourist tax and which are VAT (IVA) itself.
 */

/** Lower-cases a fee subtype and joins words with `_` (`"City Tax"` -> `"city_tax"`). */
export function normalizeFeeSubtype(
	value: string | null | undefined,
): string | null {
	const normalized =
		value
			?.trim()
			.toLowerCase()
			.replace(/[\s-]+/g, "_") ?? "";
	return normalized || null;
}

/**
 * Fee subtypes that carry the municipal tourist tax (Taxa Municipal
 * Turística). Kept in sync with the `fee_subtype` list in migration 0045.
 */
export const MUNICIPAL_TAX_FEE_SUBTYPES: ReadonlySet<string> = new Set([
	"city_tax",
	"municipal_tax",
	"tax",
	"tourist_tax",
	"touristic_tax",
]);

/** True when a fee row is the municipal tourist tax under another name. */
export function isMunicipalTaxFeeSubtype(
	value: string | null | undefined,
): boolean {
	const normalized = normalizeFeeSubtype(value);
	return normalized !== null && MUNICIPAL_TAX_FEE_SUBTYPES.has(normalized);
}

/**
 * Fee subtypes that carry VAT (IVA) itself as a separate provider line. Kept
 * in sync with the VAT exclusion in migration 0045.
 */
export const VAT_FEE_SUBTYPES: ReadonlySet<string> = new Set([
	"iva",
	"value_added_tax",
	"vat",
]);

/** True when a fee row is the VAT (IVA) line rather than a priced fee. */
export function isVatFeeSubtype(value: string | null | undefined): boolean {
	const normalized = normalizeFeeSubtype(value);
	return normalized !== null && VAT_FEE_SUBTYPES.has(normalized);
}

/** Fee subtype persisted in a charge row's raw payload (`feeSubtype`, else `type`). */
export function feeSubtypeFromRawPayload(
	payload: Record<string, unknown> | null | undefined,
): string | null {
	const value = payload?.feeSubtype ?? payload?.type;
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

const VAT_NAME_PATTERN =
	/\b(?:vat|iva|value[\s-]+added[\s-]+tax|imposto sobre o valor acrescentado)\b/i;
const MUNICIPAL_TAX_NAME_PATTERN =
	/\b(?:city|municipal|tourist|touristic|turístic[ao]|turistic[ao])\b/i;

/**
 * True when a provider tax line's display name says it is VAT (IVA), e.g.
 * "VAT", "IVA 6%" or "Value added tax". Hostify has no VAT `fee_type`: a VAT
 * fee configured there arrives as `fee_type: "tax"`, like the tourist tax, so
 * the name is the only signal. A name that also mentions the municipal or
 * tourist tax ("Tourist tax (VAT exempt)") stays the municipal tax.
 */
export function isVatChargeName(name: string | null | undefined): boolean {
	if (!name) {
		return false;
	}
	return VAT_NAME_PATTERN.test(name) && !MUNICIPAL_TAX_NAME_PATTERN.test(name);
}

export interface VatChargeClassificationInput {
	feeSubtype: string | null | undefined;
	kind: string;
	name: string | null | undefined;
}

/**
 * True for a charge row that is VAT (IVA) itself rather than a priced fee or
 * the municipal tourist tax:
 *
 * - a `fee`/`discount`/`tax` row whose fee subtype is `vat`/`iva`; or
 * - a `tax` row (Hostify `fee_type: "tax"`) named as VAT (see
 *   {@link isVatChargeName}).
 *
 * Other `tax` rows stay the municipal tourist tax.
 */
export function isVatCharge(charge: VatChargeClassificationInput): boolean {
	if (
		(charge.kind === "fee" ||
			charge.kind === "discount" ||
			charge.kind === "tax") &&
		isVatFeeSubtype(charge.feeSubtype)
	) {
		return true;
	}
	return charge.kind === "tax" && isVatChargeName(charge.name);
}
