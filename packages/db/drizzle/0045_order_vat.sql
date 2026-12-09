ALTER TABLE "order_item_charges" DROP CONSTRAINT "order_item_charges_tax_minor_nonneg";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "vat_minor" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "vat_minor" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_vat_minor_nonneg" CHECK ("orders"."vat_minor" >= 0);--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_vat_minor_nonneg" CHECK ("order_items"."vat_minor" >= 0);--> statement-breakpoint
ALTER TABLE "order_item_charges" ADD CONSTRAINT "order_item_charges_tax_minor_sign_check" CHECK ("order_item_charges"."tax_minor" >= 0 or "order_item_charges"."gross_minor" < 0);--> statement-breakpoint
-- Backfill IVA on existing stay charges that were stored without VAT, using
-- the same rule as packages/core/src/commerce/vat.ts:
-- * lodging, its fees and its discounts are VAT-inclusive at the 6% reduced
--   rate; negative (discount) rows carry negative VAT, which the tax sign
--   check above allows on any negative row;
-- * the net is the one that rebuilds the gross exactly as round(net * 1.06)
--   (inclusiveNetMinor), falling back to round(gross / 1.06);
-- * the municipal tourist tax ('tax' rows and 'fee' rows whose subtype is a
--   tourist tax, see fee-subtypes.ts) is outside VAT scope and left untouched;
-- * 'fee'/'discount' rows that are VAT itself (vat/iva subtype) carry no VAT
--   of their own; their whole amount counts as item VAT (see below);
-- * a discount only gets VAT when its stay rows have no provider-supplied
--   inclusive tax (rate unknown);
-- * rows with provider-supplied inclusive tax and items that already have a
--   fiscal document are skipped so issued invoices stay consistent.
WITH "vat_candidates" AS (
	SELECT
		c."id",
		abs(c."gross_minor") AS "gross_abs",
		CASE WHEN c."gross_minor" < 0 THEN -1 ELSE 1 END AS "gross_sign",
		greatest(c."quantity", 1) AS "unit_divisor",
		round(abs(c."gross_minor") * 10000 / 10600.0)::bigint AS "nearest_net"
	FROM "order_item_charges" AS c
	INNER JOIN "order_items" AS i ON i."id" = c."order_item_id"
	WHERE i."type" = 'accommodation'
		AND c."kind" IN ('accommodation', 'fee', 'discount')
		AND c."tax_minor" = 0
		AND c."tax_rate_basis_points" IS NULL
		AND c."gross_minor" <> 0
		AND NOT (
			c."kind" = 'fee'
			AND lower(regexp_replace(trim(coalesce(c."raw_payload"->>'feeSubtype', c."raw_payload"->>'type', '')), '[\s-]+', '_', 'g'))
				IN ('city_tax', 'municipal_tax', 'tax', 'tourist_tax', 'touristic_tax')
		)
		AND NOT (
			c."kind" IN ('fee', 'discount')
			AND lower(regexp_replace(trim(coalesce(c."raw_payload"->>'feeSubtype', c."raw_payload"->>'type', '')), '[\s-]+', '_', 'g'))
				IN ('iva', 'value_added_tax', 'vat')
		)
		AND NOT (
			c."kind" = 'discount'
			AND EXISTS (
				SELECT 1 FROM "order_item_charges" AS base
				WHERE base."order_item_id" = c."order_item_id"
					AND base."kind" = 'accommodation'
					AND base."tax_minor" <> 0
			)
		)
		AND NOT EXISTS (
			SELECT 1 FROM "order_invoices" AS inv WHERE inv."order_item_id" = i."id"
		)
),
"vat_nets" AS (
	SELECT
		"id",
		"gross_abs",
		"gross_sign",
		"unit_divisor",
		CASE
			WHEN round("nearest_net" * 10600 / 10000.0) = "gross_abs" THEN "nearest_net"
			WHEN round(("nearest_net" - 1) * 10600 / 10000.0) = "gross_abs" THEN "nearest_net" - 1
			WHEN round(("nearest_net" + 1) * 10600 / 10000.0) = "gross_abs" THEN "nearest_net" + 1
			ELSE "nearest_net"
		END AS "net_abs"
	FROM "vat_candidates"
)
UPDATE "order_item_charges" AS c
SET
	"tax_minor" = n."gross_sign" * (n."gross_abs" - n."net_abs"),
	"net_minor" = n."gross_sign" * n."net_abs",
	-- floor(x + 0.5) matches Math.round in buildDraftOrderRows.
	"unit_net_minor" = floor(n."gross_sign" * n."net_abs" / n."unit_divisor" + 0.5)::bigint,
	"tax_rate_basis_points" = 600
FROM "vat_nets" AS n
WHERE c."id" = n."id";--> statement-breakpoint
-- Item VAT follows sumChargeVatMinor: a row that is VAT itself (vat/iva
-- subtype, or a 'tax' row named VAT/IVA, see isVatCharge in fee-subtypes.ts)
-- counts with its whole gross; other 'tax' rows are the municipal tax.
UPDATE "order_items" AS i
SET "vat_minor" = greatest(0, coalesce((
	SELECT sum(
		CASE
			WHEN (
				c."kind" IN ('fee', 'discount', 'tax')
				AND lower(regexp_replace(trim(coalesce(c."raw_payload"->>'feeSubtype', c."raw_payload"->>'type', '')), '[\s-]+', '_', 'g'))
					IN ('iva', 'value_added_tax', 'vat')
			) OR (
				c."kind" = 'tax'
				AND c."name" ~* '\m(vat|iva|value[\s-]+added[\s-]+tax|imposto sobre o valor acrescentado)\M'
				AND c."name" !~* '\m(city|municipal|tourist|touristic|turístic[ao]|turistic[ao])\M'
			) THEN c."gross_minor"
			WHEN c."kind" = 'tax' THEN 0
			ELSE c."tax_minor"
		END
	)
	FROM "order_item_charges" AS c
	WHERE c."order_item_id" = i."id"
), 0))
WHERE i."type" = 'accommodation';--> statement-breakpoint
UPDATE "orders" AS o
SET "vat_minor" = coalesce((
	SELECT sum(i."vat_minor") FROM "order_items" AS i WHERE i."order_id" = o."id"
), 0);
