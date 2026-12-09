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
