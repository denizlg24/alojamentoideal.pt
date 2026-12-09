ALTER TABLE "order_item_charges" DROP CONSTRAINT "order_item_charges_tax_minor_nonneg";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "vat_minor" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "vat_minor" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_vat_minor_nonneg" CHECK ("orders"."vat_minor" >= 0);--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_vat_minor_nonneg" CHECK ("order_items"."vat_minor" >= 0);--> statement-breakpoint
ALTER TABLE "order_item_charges" ADD CONSTRAINT "order_item_charges_tax_minor_sign_check" CHECK (("order_item_charges"."kind" = 'discount' and "order_item_charges"."tax_minor" <= 0) or ("order_item_charges"."kind" <> 'discount' and "order_item_charges"."tax_minor" >= 0));--> statement-breakpoint
-- Backfill IVA on existing stay charges that were stored without VAT. Lodging,
-- its fees and its discounts are VAT-inclusive at the 6% reduced rate; the
-- municipal tourist tax ('tax' rows) is outside VAT scope and left untouched.
-- Rows with provider-supplied inclusive tax and items that already have a
-- fiscal document are skipped so issued invoices stay consistent.
UPDATE "order_item_charges" AS c
SET
	"tax_minor" = sign(c."gross_minor") * (abs(c."gross_minor") - round(abs(c."gross_minor") * 10000 / 10600.0)::bigint),
	"net_minor" = sign(c."gross_minor") * round(abs(c."gross_minor") * 10000 / 10600.0)::bigint,
	"unit_net_minor" = round(
		sign(c."gross_minor") * round(abs(c."gross_minor") * 10000 / 10600.0) / greatest(c."quantity", 1)
	)::bigint,
	"tax_rate_basis_points" = 600
FROM "order_items" AS i
WHERE c."order_item_id" = i."id"
	AND i."type" = 'accommodation'
	AND c."kind" IN ('accommodation', 'fee', 'discount')
	AND c."tax_minor" = 0
	AND c."tax_rate_basis_points" IS NULL
	AND c."gross_minor" <> 0
	AND NOT EXISTS (
		SELECT 1 FROM "order_invoices" AS inv WHERE inv."order_item_id" = i."id"
	);--> statement-breakpoint
UPDATE "order_items" AS i
SET "vat_minor" = greatest(0, coalesce((
	SELECT sum(c."tax_minor")
	FROM "order_item_charges" AS c
	WHERE c."order_item_id" = i."id" AND c."kind" <> 'tax'
), 0))
WHERE i."type" = 'accommodation';--> statement-breakpoint
UPDATE "orders" AS o
SET "vat_minor" = coalesce((
	SELECT sum(i."vat_minor") FROM "order_items" AS i WHERE i."order_id" = o."id"
), 0);
