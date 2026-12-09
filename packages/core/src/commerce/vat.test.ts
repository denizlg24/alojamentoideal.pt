import { describe, expect, test } from "bun:test";
import type { AppliedDiscountSnapshot } from "@workspace/db";
import {
	buildInvoiceLine,
	editableInvoiceLinesTotalMinor,
	toEditableInvoiceLine,
} from "../invoicing/invoices";
import { buildDiscountChargeRow, buildDraftOrderRows } from "./orders";
import type {
	DraftOrderContactInput,
	ListingDisplaySnapshot,
	NormalizedAccommodationQuoteSnapshot,
} from "./types";
import {
	ACCOMMODATION_VAT_RATE_BASIS_POINTS,
	chargeVatRateBasisPoints,
	inclusiveVatMinor,
	sumChargeVatMinor,
} from "./vat";

describe("inclusiveVatMinor", () => {
	test("carves 6% IVA out of a VAT-inclusive amount", () => {
		// 450.00 / 1.06 = 424.528... -> net 424.53, VAT 25.47
		expect(inclusiveVatMinor(45_000, 600)).toBe(2547);
		expect(inclusiveVatMinor(10_600, 600)).toBe(600);
	});

	test("keeps the sign of negative amounts", () => {
		expect(inclusiveVatMinor(-4500, 600)).toBe(-255);
	});

	test("is zero for zero amounts or rates", () => {
		expect(inclusiveVatMinor(0, 600)).toBe(0);
		expect(inclusiveVatMinor(5000, 0)).toBe(0);
		expect(Object.is(inclusiveVatMinor(-1, 600), 0)).toBe(true);
	});
});

describe("chargeVatRateBasisPoints", () => {
	test("applies the reduced lodging rate to stay charges", () => {
		expect(chargeVatRateBasisPoints("accommodation", "accommodation")).toBe(
			ACCOMMODATION_VAT_RATE_BASIS_POINTS,
		);
		expect(chargeVatRateBasisPoints("accommodation", "fee")).toBe(600);
		expect(chargeVatRateBasisPoints("accommodation", "discount")).toBe(600);
	});

	test("leaves the municipal tax and activities outside VAT", () => {
		expect(chargeVatRateBasisPoints("accommodation", "tax")).toBeNull();
		expect(chargeVatRateBasisPoints("activity", "activity")).toBeNull();
		expect(chargeVatRateBasisPoints("activity", "discount")).toBeNull();
	});
});

describe("stay order with VAT and municipal tax", () => {
	test("stores VAT as its own figure next to the municipal tax", () => {
		const rows = buildDraftOrderRows(source(), contact());

		// Charged total is unchanged: VAT is already inside the prices.
		expect(rows.item.totalMinor).toBe(52_800);
		// Municipal tax stays exactly what it was: the City Tax line only.
		expect(rows.item.taxMinor).toBe(2800);
		// IVA 6%: 25.47 on the stay + 2.83 on cleaning.
		expect(rows.item.vatMinor).toBe(2830);

		expect(rows.charges).toEqual([
			expect.objectContaining({
				grossMinor: 45_000,
				kind: "accommodation",
				netMinor: 42_453,
				taxMinor: 2547,
				taxRateBasisPoints: 600,
			}),
			expect.objectContaining({
				grossMinor: 5000,
				kind: "fee",
				netMinor: 4717,
				taxMinor: 283,
				taxRateBasisPoints: 600,
			}),
			expect.objectContaining({
				grossMinor: 2800,
				kind: "tax",
				netMinor: 0,
				taxMinor: 2800,
				taxRateBasisPoints: null,
			}),
		]);
	});

	test("nets a promotion's VAT out of the stay VAT", () => {
		const rows = buildDraftOrderRows(source(), contact());
		const discountRow = buildDiscountChargeRow(
			promotion(),
			4500,
			rows.charges.length + 1,
			chargeVatRateBasisPoints("accommodation", "discount"),
		);

		expect(discountRow).toMatchObject({
			grossMinor: -4500,
			netMinor: -4245,
			taxMinor: -255,
			taxRateBasisPoints: 600,
			unitNetMinor: -4245,
		});
		expect(sumChargeVatMinor([...rows.charges, discountRow])).toBe(2575);
	});

	test("invoices the stay at 6% and the municipal tax as exempt", () => {
		const rows = buildDraftOrderRows(source(), contact());
		const discountRow = buildDiscountChargeRow(promotion(), 4500, 4, 600);
		const lines = [...rows.charges, discountRow].map((charge) =>
			buildInvoiceLine({ ...charge, feeSubtype: null }),
		);

		expect(
			lines.map(({ price, productId, reasonCode, vat }) => ({
				price,
				productId,
				reasonCode,
				vat,
			})),
		).toEqual([
			{ price: "424.53", productId: "AL", reasonCode: undefined, vat: 6 },
			{ price: "47.17", productId: "EXTRAS", reasonCode: undefined, vat: 6 },
			{ price: "28.00", productId: "TMT", reasonCode: "M99", vat: 0 },
			{ price: "-42.45", productId: "EXTRAS", reasonCode: undefined, vat: 6 },
		]);
		// The fiscal document still adds up to what the guest paid.
		expect(
			editableInvoiceLinesTotalMinor(lines.map(toEditableInvoiceLine)),
		).toBe(52_800 - 4500);
	});

	test("keeps a provider-supplied inclusive tax instead of re-deriving it", () => {
		const input = source();
		const [stay] = input.quote.feeLines;
		if (!stay) {
			throw new Error("fixture must have a stay line");
		}
		stay.inclusiveTaxMinor = 2000;

		const rows = buildDraftOrderRows(input, contact());

		expect(rows.charges[0]).toMatchObject({
			netMinor: 43_000,
			taxMinor: 2000,
			taxRateBasisPoints: null,
		});
		expect(rows.item.vatMinor).toBe(2283);
	});
});

function source() {
	return {
		cartItemId: "item_1",
		position: 1,
		quote: quoteSnapshot(),
		snapshot: listingSnapshot(),
	};
}

function promotion(): AppliedDiscountSnapshot {
	return {
		amountMinor: null,
		couponId: "co_pct",
		currency: null,
		percentBasisPoints: 1000,
		promotionCode: "SAVE10",
		source: "stripe",
		type: "percentage",
	};
}

/** Seven nights for two guests: stay 450.00, cleaning 50.00, City Tax 28.00. */
function quoteSnapshot(): NormalizedAccommodationQuoteSnapshot {
	return {
		adults: 2,
		checkIn: "2026-07-01",
		checkOut: "2026-07-08",
		children: 0,
		cleaningFeeMinor: 5000,
		currency: "EUR",
		expiresAt: new Date("2026-06-22T12:05:00.000Z"),
		externalAccountId: "acct_1",
		feeLines: [
			{
				amountMinor: null,
				chargeLabel: "Stay",
				inclusiveTaxMinor: null,
				isBasePrice: true,
				name: "Accommodation",
				providerPayload: null,
				quantity: 7,
				totalMinor: 45_000,
				type: "accommodation",
			},
			{
				amountMinor: 5000,
				chargeLabel: null,
				inclusiveTaxMinor: null,
				isBasePrice: false,
				name: "Cleaning fee",
				providerPayload: null,
				quantity: 1,
				totalMinor: 5000,
				type: "cleaning",
			},
			{
				amountMinor: 200,
				chargeLabel: "Per guest / night",
				inclusiveTaxMinor: null,
				isBasePrice: false,
				name: "City Tax",
				providerPayload: null,
				quantity: 14,
				totalMinor: 2800,
				type: "tax",
			},
		],
		fetchedAt: new Date("2026-06-22T12:00:00.000Z"),
		guests: 2,
		housingFeeMinor: 45_000,
		id: "quote_1",
		infants: 0,
		listingExternalId: "123",
		nightlyAverageMinor: 6429,
		nights: 7,
		pets: 0,
		provider: "hostify",
		providerPayload: {},
		subtotalMinor: 50_000,
		taxMinor: 2800,
		totalMinor: 52_800,
		validationStatus: "valid",
	};
}

function listingSnapshot(): ListingDisplaySnapshot {
	return {
		city: "Porto",
		country: "Portugal",
		imageUrl: null,
		listingId: "123",
		locationLabel: "Porto, Portugal",
		propertyTimezone: "Europe/Lisbon",
		provider: "hostify",
		title: "Porto apartment",
	} as ListingDisplaySnapshot;
}

function contact(): DraftOrderContactInput {
	return {
		billingAddress: {},
		companyName: null,
		dateOfBirth: null,
		email: "guest@example.com",
		firstName: "Ada",
		isCompany: false,
		language: "en",
		lastName: "Lovelace",
		name: "Ada Lovelace",
		notes: null,
		phoneE164: "+351910000000",
		taxNumber: null,
	} as DraftOrderContactInput;
}
