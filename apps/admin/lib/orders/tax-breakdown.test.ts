import { describe, expect, test } from "bun:test";
import type {
	OrderDetailCharge,
	OrderDetailPricing,
	OrderItemPricing,
} from "@workspace/core/commerce";
import {
	formatVatRate,
	itemTaxBreakdown,
	orderTaxBreakdown,
} from "./tax-breakdown";

function charge(
	overrides: Partial<OrderDetailCharge> &
		Pick<OrderDetailCharge, "grossMinor" | "kind" | "name">,
): OrderDetailCharge {
	return {
		feeSubtype: null,
		position: 0,
		quantity: "1.00",
		taxMinor: 0,
		taxRateBasisPoints: null,
		...overrides,
	};
}

function itemPricing(
	overrides: Partial<OrderItemPricing> = {},
): OrderItemPricing {
	return {
		currency: "EUR",
		discountMinor: 0,
		subtotalMinor: 14_946,
		taxMinor: 1800,
		totalMinor: 16_746,
		vatMinor: 846,
		...overrides,
	};
}

function orderPricing(
	overrides: Partial<OrderDetailPricing> = {},
): OrderDetailPricing {
	return {
		amountPaidMinor: 16_746,
		amountRefundedMinor: 0,
		currency: "EUR",
		discountMinor: 0,
		subtotalMinor: 14_946,
		taxMinor: 1800,
		totalMinor: 16_746,
		vatMinor: 846,
		...overrides,
	};
}

const municipalTax = () =>
	charge({
		feeSubtype: "tax",
		grossMinor: 1800,
		kind: "tax",
		name: "Municipal tax",
		taxMinor: 1800,
	});

// AI-2026-F3255B81: 167.46 charged = 149.46 stay (6% VAT included: net
// 141.00 + VAT 8.46) + 18.00 municipal tax.
const expectedF3255B81 = {
	accommodationMinor: 14_946,
	accommodationNetMinor: 14_100,
	municipalTaxMinor: 1800,
	totalMinor: 16_746,
	vatMinor: 846,
	vatRateBasisPoints: 600,
};

describe("itemTaxBreakdown", () => {
	test("splits a VAT-inclusive stay and the municipal tax (AI-2026-F3255B81)", () => {
		const breakdown = itemTaxBreakdown({
			charges: [
				charge({
					grossMinor: 14_946,
					kind: "accommodation",
					name: "Accommodation",
					taxMinor: 846,
					taxRateBasisPoints: 600,
				}),
				municipalTax(),
			],
			pricing: itemPricing(),
			type: "accommodation",
		});

		expect(breakdown).toMatchObject({
			...expectedF3255B81,
			adjustmentsMinor: 0,
			mismatches: [],
			otherMinor: 0,
		});
		expect(
			(breakdown?.accommodationNetMinor ?? 0) + (breakdown?.vatMinor ?? 0),
		).toBe(breakdown?.accommodationMinor ?? -1);
	});

	test("folds a provider VAT row into the accommodation, not the municipal tax", () => {
		// Stay priced net (141.00) plus a Hostify `tax` line named VAT (8.46).
		// Older orders stored that row as municipal tax and counted its VAT
		// twice; the breakdown shows the right split and reports the gap.
		const breakdown = itemTaxBreakdown({
			charges: [
				charge({
					grossMinor: 14_100,
					kind: "accommodation",
					name: "Accommodation",
					taxMinor: 798,
					taxRateBasisPoints: 600,
				}),
				municipalTax(),
				charge({
					feeSubtype: "tax",
					grossMinor: 846,
					kind: "tax",
					name: "VAT",
				}),
			],
			pricing: itemPricing({ taxMinor: 2646, vatMinor: 1644 }),
			type: "accommodation",
		});

		expect(breakdown).toMatchObject(expectedF3255B81);
		expect(breakdown?.mismatches).toEqual([
			{ computedMinor: 1800, field: "municipalTax", storedMinor: 2646 },
			{ computedMinor: 846, field: "vat", storedMinor: 1644 },
		]);
	});

	test("recognises a VAT row by its fee subtype", () => {
		const breakdown = itemTaxBreakdown({
			charges: [
				charge({
					grossMinor: 14_100,
					kind: "accommodation",
					name: "Accommodation",
					taxMinor: 798,
					taxRateBasisPoints: 600,
				}),
				municipalTax(),
				charge({
					feeSubtype: "vat",
					grossMinor: 846,
					kind: "fee",
					name: "Government fee",
				}),
			],
			pricing: itemPricing(),
			type: "accommodation",
		});

		expect(breakdown).toMatchObject({ ...expectedF3255B81, mismatches: [] });
	});

	test("never changes the stored total and reports charge rows that do not add up", () => {
		const breakdown = itemTaxBreakdown({
			charges: [
				charge({
					grossMinor: 14_900,
					kind: "accommodation",
					name: "Accommodation",
					taxMinor: 843,
					taxRateBasisPoints: 600,
				}),
				municipalTax(),
			],
			pricing: itemPricing({ vatMinor: 843 }),
			type: "accommodation",
		});

		expect(breakdown?.totalMinor).toBe(16_746);
		expect(breakdown?.accommodationMinor).toBe(14_946);
		expect(breakdown?.mismatches).toEqual([
			{ computedMinor: 16_700, field: "total", storedMinor: 16_746 },
		]);
	});

	test("uses the stored figures when the item has no charge rows", () => {
		expect(
			itemTaxBreakdown({
				charges: [],
				pricing: itemPricing(),
				type: "accommodation",
			}),
		).toMatchObject({
			...expectedF3255B81,
			mismatches: [],
			vatRateBasisPoints: null,
		});
	});

	test("puts activities outside the accommodation VAT split", () => {
		expect(
			itemTaxBreakdown({
				charges: [charge({ grossMinor: 6000, kind: "activity", name: "Tour" })],
				pricing: itemPricing({
					subtotalMinor: 6000,
					taxMinor: 0,
					totalMinor: 6000,
					vatMinor: 0,
				}),
				type: "activity",
			}),
		).toMatchObject({
			accommodationMinor: 0,
			municipalTaxMinor: 0,
			otherMinor: 6000,
			totalMinor: 6000,
			vatMinor: 0,
		});
	});

	test("is null without pricing", () => {
		expect(
			itemTaxBreakdown({ charges: null, pricing: null, type: "accommodation" }),
		).toBeNull();
	});
});

describe("orderTaxBreakdown", () => {
	const stayCharges = [
		charge({
			grossMinor: 14_946,
			kind: "accommodation",
			name: "Accommodation",
			taxMinor: 846,
			taxRateBasisPoints: 600,
		}),
		municipalTax(),
	];

	test("matches the stored order for AI-2026-F3255B81", () => {
		expect(
			orderTaxBreakdown(orderPricing(), [
				{
					charges: stayCharges,
					pricing: itemPricing(),
					type: "accommodation",
				},
			]),
		).toEqual({
			...expectedF3255B81,
			adjustmentsMinor: 0,
			currency: "EUR",
			mismatches: [],
			otherMinor: 0,
		});
	});

	test("reports stored order VAT and municipal tax that disagree", () => {
		const breakdown = orderTaxBreakdown(
			orderPricing({ taxMinor: 2646, vatMinor: 1644 }),
			[{ charges: stayCharges, pricing: itemPricing(), type: "accommodation" }],
		);

		expect(breakdown).toMatchObject(expectedF3255B81);
		expect(breakdown.mismatches).toEqual([
			{ computedMinor: 1800, field: "municipalTax", storedMinor: 2646 },
			{ computedMinor: 846, field: "vat", storedMinor: 1644 },
		]);
	});

	test("keeps activities and order adjustments apart from the accommodation", () => {
		const breakdown = orderTaxBreakdown(
			orderPricing({ totalMinor: 16_746 + 6000 - 500 }),
			[
				{
					charges: stayCharges,
					pricing: itemPricing(),
					type: "accommodation",
				},
				{
					charges: [],
					pricing: itemPricing({
						subtotalMinor: 6000,
						taxMinor: 0,
						totalMinor: 6000,
						vatMinor: 0,
					}),
					type: "activity",
				},
			],
		);

		expect(breakdown).toMatchObject({
			accommodationMinor: 14_946,
			adjustmentsMinor: -500,
			municipalTaxMinor: 1800,
			otherMinor: 6000,
			totalMinor: 22_246,
			vatMinor: 846,
			vatRateBasisPoints: 600,
		});
		expect(
			breakdown.accommodationMinor +
				breakdown.municipalTaxMinor +
				breakdown.otherMinor +
				breakdown.adjustmentsMinor,
		).toBe(breakdown.totalMinor);
	});
});

test("formatVatRate", () => {
	expect(formatVatRate(600)).toBe("6%");
	expect(formatVatRate(650)).toBe("6.5%");
});
