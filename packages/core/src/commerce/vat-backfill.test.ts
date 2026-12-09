import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { inclusiveVatMinor } from "./vat";

/**
 * Runs migration 0045 (order VAT backfill) on an in-memory Postgres seeded
 * with pre-0045 stay orders, and checks the backfill against the TypeScript
 * VAT rules in `./vat`, which checkout uses for new orders.
 */
const DRIZZLE_DIR = new URL("../../../db/drizzle/", import.meta.url);
const VAT_MIGRATION = "0045_order_vat";
const SWEEP_SIZE = 20_000;

interface ChargeRow {
	gross_minor: string;
	id: string;
	net_minor: string;
	quantity: string;
	tax_minor: string;
	tax_rate_basis_points: number | null;
	unit_net_minor: string;
}

let db: PGlite;

async function applyMigration(tag: string): Promise<void> {
	const sql = readFileSync(new URL(`${tag}.sql`, DRIZZLE_DIR), "utf8");
	for (const statement of sql.split("--> statement-breakpoint")) {
		if (statement.trim()) {
			await db.exec(statement);
		}
	}
}

async function charge(id: string): Promise<ChargeRow> {
	const result = await db.query<ChargeRow>(
		`select id, gross_minor::text, net_minor::text, quantity::text,
			tax_minor::text, tax_rate_basis_points, unit_net_minor::text
		from order_item_charges where id = $1`,
		[id],
	);
	const row = result.rows[0];
	if (!row) {
		throw new Error(`missing charge ${id}`);
	}
	return row;
}

async function vatOf(table: "orders" | "order_items", id: string) {
	const result = await db.query<{ vat_minor: string }>(
		`select vat_minor::text from ${table} where id = $1`,
		[id],
	);
	return Number(result.rows[0]?.vat_minor);
}

/** Expected backfilled row for a VAT-rated charge, from the TS rules. */
function expectedVatRow(grossMinor: number, quantity: number) {
	const taxMinor = inclusiveVatMinor(grossMinor, 600);
	const netMinor = grossMinor - taxMinor;
	return {
		net_minor: String(netMinor),
		tax_minor: String(taxMinor),
		tax_rate_basis_points: 600,
		unit_net_minor: String(Math.round(netMinor / Math.max(quantity, 1))),
	};
}

beforeAll(async () => {
	db = new PGlite({ extensions: { pg_trgm, unaccent } });
	const journal = JSON.parse(
		readFileSync(new URL("meta/_journal.json", DRIZZLE_DIR), "utf8"),
	) as { entries: { tag: string }[] };
	for (const { tag } of journal.entries) {
		if (tag === VAT_MIGRATION) {
			break;
		}
		await applyMigration(tag);
	}

	await db.exec(`
		insert into orders (id, currency, public_reference, subtotal_minor, total_minor)
		values
			('o_stay', 'EUR', 'AI-TEST-STAY', 47000, 48800),
			('o_provider', 'EUR', 'AI-TEST-PROV', 45500, 45500),
			('o_invoiced', 'EUR', 'AI-TEST-INV', 10000, 10000),
			('o_activity', 'EUR', 'AI-TEST-ACT', 5000, 5000),
			('o_vat', 'EUR', 'AI-TEST-VAT', 45000, 48900),
			('o_sweep', 'EUR', 'AI-TEST-SWEEP', 0, 0);

		insert into order_items (id, order_id, catalog_snapshot, currency, position,
			subtotal_minor, title_snapshot, total_minor, type)
		values
			('i_stay', 'o_stay', '{}', 'EUR', 1, 47000, 'Stay', 48800, 'accommodation'),
			('i_provider', 'o_provider', '{}', 'EUR', 1, 45500, 'Stay', 45500, 'accommodation'),
			('i_invoiced', 'o_invoiced', '{}', 'EUR', 1, 10000, 'Stay', 10000, 'accommodation'),
			('i_activity', 'o_activity', '{}', 'EUR', 1, 5000, 'Tour', 5000, 'activity'),
			('i_vat', 'o_vat', '{}', 'EUR', 1, 45000, 'Stay', 48900, 'accommodation'),
			('i_sweep', 'o_sweep', '{}', 'EUR', 1, 0, 'Sweep', 0, 'accommodation');

		insert into order_item_charges (id, order_item_id, position, kind, name,
			gross_minor, net_minor, unit_net_minor, quantity, tax_minor, raw_payload)
		values
			('c_stay', 'i_stay', 1, 'accommodation', 'Accommodation', 45000, 45000, 6429, 7, 0, '{"feeSubtype":"accommodation"}'),
			('c_cleaning', 'i_stay', 2, 'fee', 'Cleaning fee', 5000, 5000, 5000, 1, 0, '{"feeSubtype":"cleaning"}'),
			('c_city_tax', 'i_stay', 3, 'tax', 'City Tax', 2800, 0, 0, 14, 2800, '{"feeSubtype":"tax"}'),
			('c_tourist_fee', 'i_stay', 4, 'fee', 'Tourist tax', 1400, 1400, 1400, 1, 0, '{"feeSubtype":"City Tax"}'),
			('c_credit', 'i_stay', 5, 'discount', 'Long stay credit', -1000, -1000, -1000, 1, 0, '{"feeSubtype":"credit"}'),
			('c_promo', 'i_stay', 6, 'discount', 'Promotion SAVE10', -4500, -4500, -4500, 1, 0, '{"source":"stripe"}'),
			('c_prov_stay', 'i_provider', 1, 'accommodation', 'Accommodation', 45000, 43000, 43000, 1, 2000, null),
			('c_prov_cleaning', 'i_provider', 2, 'fee', 'Cleaning fee', 5000, 5000, 5000, 1, 0, '{"feeSubtype":"cleaning"}'),
			('c_prov_promo', 'i_provider', 3, 'discount', 'Promotion SAVE10', -4500, -4500, -4500, 1, 0, null),
			('c_inv_stay', 'i_invoiced', 1, 'accommodation', 'Accommodation', 10000, 10000, 10000, 1, 0, null),
			('c_activity', 'i_activity', 1, 'activity', 'Tour', 5000, 5000, 5000, 1, 0, null),
			('c_vat_stay', 'i_vat', 1, 'accommodation', 'Accommodation', 45000, 45000, 45000, 1, 0, '{"feeSubtype":"accommodation"}'),
			('c_vat_fee', 'i_vat', 2, 'fee', 'VAT', 1200, 1200, 1200, 1, 0, '{"feeSubtype":"vat"}'),
			('c_vat_tax', 'i_vat', 3, 'tax', 'IVA 6%', 2700, 0, 0, 1, 2700, '{"feeSubtype":"tax"}'),
			('c_vat_city_tax', 'i_vat', 4, 'tax', 'City Tax', 800, 0, 0, 1, 800, '{"feeSubtype":"tax"}');

		insert into order_item_charges (id, order_item_id, position, kind, name,
			gross_minor, net_minor, unit_net_minor, quantity, tax_minor)
		select 'c_sweep_' || n, 'i_sweep', n, 'fee', 'Sweep', n, n, n, 1, 0
		from generate_series(1, ${SWEEP_SIZE}) as n;

		insert into order_invoices (id, order_id, order_item_id, currency, total_minor)
		values ('inv_1', 'o_invoiced', 'i_invoiced', 'EUR', 10000);
	`);

	await applyMigration(VAT_MIGRATION);
}, 120_000);

describe("migration 0045 VAT backfill", () => {
	test("carves 6% out of stay, fee, credit and promotion rows", async () => {
		expect(await charge("c_stay")).toMatchObject(expectedVatRow(45_000, 7));
		expect(await charge("c_cleaning")).toMatchObject(expectedVatRow(5000, 1));
		expect(await charge("c_credit")).toMatchObject(expectedVatRow(-1000, 1));
		expect(await charge("c_promo")).toMatchObject(expectedVatRow(-4500, 1));
		expect(await charge("c_promo")).toMatchObject({ tax_minor: "-255" });
	});

	test("leaves the municipal tax untouched, including tourist-tax fees", async () => {
		expect(await charge("c_city_tax")).toMatchObject({
			net_minor: "0",
			tax_minor: "2800",
			tax_rate_basis_points: null,
		});
		expect(await charge("c_tourist_fee")).toMatchObject({
			net_minor: "1400",
			tax_minor: "0",
			tax_rate_basis_points: null,
		});
	});

	test("sums item and order VAT without the municipal tax", async () => {
		// 25.47 stay + 2.83 cleaning - 0.57 credit - 2.55 promotion
		expect(await vatOf("order_items", "i_stay")).toBe(2547 + 283 - 57 - 255);
		expect(await vatOf("orders", "o_stay")).toBe(2518);
	});

	test("counts provider VAT rows whole into item VAT", async () => {
		// The VAT rows themselves are not re-taxed.
		expect(await charge("c_vat_fee")).toMatchObject({
			tax_minor: "0",
			tax_rate_basis_points: null,
		});
		expect(await charge("c_vat_tax")).toMatchObject({ tax_minor: "2700" });
		// 25.47 stay + 12.00 VAT fee row + 27.00 VAT tax row; City Tax excluded.
		expect(await vatOf("order_items", "i_vat")).toBe(2547 + 1200 + 2700);
		expect(await vatOf("orders", "o_vat")).toBe(2547 + 1200 + 2700);
	});

	test("keeps a provider tax and gives its discount no statutory VAT", async () => {
		expect(await charge("c_prov_stay")).toMatchObject({
			tax_minor: "2000",
			tax_rate_basis_points: null,
		});
		expect(await charge("c_prov_cleaning")).toMatchObject(
			expectedVatRow(5000, 1),
		);
		expect(await charge("c_prov_promo")).toMatchObject({
			net_minor: "-4500",
			tax_minor: "0",
			tax_rate_basis_points: null,
		});
		expect(await vatOf("order_items", "i_provider")).toBe(2000 + 283);
	});

	test("skips invoiced items and activities", async () => {
		expect(await charge("c_inv_stay")).toMatchObject({
			tax_minor: "0",
			tax_rate_basis_points: null,
		});
		expect(await vatOf("order_items", "i_invoiced")).toBe(0);
		expect(await charge("c_activity")).toMatchObject({ tax_minor: "0" });
		expect(await vatOf("order_items", "i_activity")).toBe(0);
	});

	test("matches the TypeScript VAT rule for every gross in the sweep", async () => {
		const result = await db.query<{ gross: string; tax: string }>(
			`select gross_minor::text as gross, tax_minor::text as tax
			from order_item_charges where order_item_id = 'i_sweep'`,
		);
		expect(result.rows).toHaveLength(SWEEP_SIZE);
		const mismatches = result.rows.filter(
			(row) => Number(row.tax) !== inclusiveVatMinor(Number(row.gross), 600),
		);
		expect(mismatches).toEqual([]);
	});
});
