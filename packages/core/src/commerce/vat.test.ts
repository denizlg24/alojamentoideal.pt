import { describe, expect, test } from "bun:test";
import type { AppliedDiscountSnapshot } from "@workspace/db";
import {
	buildChargeInvoiceLines,
	buildInvoiceLine,
	editableInvoiceLinesTotalMinor,
	toEditableInvoiceLine,
} from "../invoicing/invoices";
import { feeSubtypeFromRawPayload } from "./fee-subtypes";
import {
	buildAccommodationItemCharges,
	buildDiscountChargeRow,
	buildDraftOrderRows,
	stayDiscountVatRateBasisPoints,
} from "./orders";
import type {
	DraftOrderContactInput,
	ListingDisplaySnapshot,
	NormalizedAccommodationQuoteSnapshot,
} from "./types";
import {
	ACCOMMODATION_VAT_RATE_BASIS_POINTS,
	allocateProviderVatMinor,
	chargeVatRateBasisPoints,
	compareProviderVat,
	inclusiveNetMinor,
	inclusiveVatMinor,
	sumChargeVatMinor,
	vatInclusiveGrossMinor,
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

describe("inclusiveNetMinor", () => {
	test("picks the net that rebuilds the gross whenever one exists", () => {
		let unreachable = 0;
		for (let gross = 1; gross < 100_000; gross += 1) {
			const net = inclusiveNetMinor(gross, 600);
			const rebuilt = vatInclusiveGrossMinor(net, 600);
			const reachable = [net - 1, net, net + 1].some(
				(candidate) => vatInclusiveGrossMinor(candidate, 600) === gross,
			);
			if (reachable) {
				expect(rebuilt).toBe(gross);
			} else {
				unreachable += 1;
				// round(net * 1.06) skips this cent: closest net, one cent off.
				expect(Math.abs(rebuilt - gross)).toBe(1);
			}
			expect(net + inclusiveVatMinor(gross, 600)).toBe(gross);
			expect(inclusiveNetMinor(-gross, 600)).toBe(-net);
		}
		// About 0.06 / 1.06 of cent amounts have no exact 6% net.
		expect(unreachable).toBe(5660);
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

	test("leaves tourist-tax fee subtypes outside VAT", () => {
		for (const subtype of [
			"city_tax",
			"City Tax",
			"municipal-tax",
			"tourist_tax",
			"touristic_tax",
		]) {
			expect(
				chargeVatRateBasisPoints("accommodation", "fee", subtype),
			).toBeNull();
		}
		expect(chargeVatRateBasisPoints("accommodation", "fee", "cleaning")).toBe(
			600,
		);
	});

	test("carves no VAT out of a provider VAT row", () => {
		for (const subtype of ["vat", "VAT", "iva", "value-added-tax"]) {
			expect(
				chargeVatRateBasisPoints("accommodation", "fee", subtype),
			).toBeNull();
			expect(
				chargeVatRateBasisPoints("accommodation", "discount", subtype),
			).toBeNull();
		}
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

describe("invoice lines add up to what the guest paid", () => {
	test("absorbs the cent a 6% line cannot reach (50.08 stay)", () => {
		// No net rebuilds 50.08 at 6%: 47.24 -> 50.07, 47.25 -> 50.09.
		expect(vatInclusiveGrossMinor(inclusiveNetMinor(5008, 600), 600)).not.toBe(
			5008,
		);
		const input = source();
		input.quote.feeLines = [
			{ ...stayLine(), totalMinor: 5008 },
			cleaningLine(),
			cityTaxLine(),
		];
		const rows = buildDraftOrderRows(input, contact());
		const charges = rows.charges.map((charge) => ({
			...charge,
			feeSubtype: null,
		}));

		const naive = editableInvoiceLinesTotalMinor(
			charges.map(buildInvoiceLine).map(toEditableInvoiceLine),
		);
		expect(naive).not.toBe(5008 + 5000 + 2800);

		const lines = buildChargeInvoiceLines(charges);
		expect(
			editableInvoiceLinesTotalMinor(lines.map(toEditableInvoiceLine)),
		).toBe(5008 + 5000 + 2800);
	});

	test("matches the gross total across a sweep of stay prices", () => {
		for (let stay = 10_000; stay < 12_000; stay += 1) {
			const input = source();
			input.quote.feeLines = [
				{ ...stayLine(), totalMinor: stay },
				cleaningLine(),
				cityTaxLine(),
			];
			const rows = buildDraftOrderRows(input, contact());
			const { charges } = buildAccommodationItemCharges(rows, promotion(), 999);
			const gross = charges.reduce((sum, charge) => sum + charge.grossMinor, 0);
			const lines = buildChargeInvoiceLines(
				charges.map((charge) => ({ ...charge, feeSubtype: null })),
			);
			expect(
				editableInvoiceLinesTotalMinor(lines.map(toEditableInvoiceLine)),
			).toBe(gross);
		}
	});
});

describe("negative and tourist-tax fee lines", () => {
	test("a negative fee is stored as a discount with negative VAT", () => {
		const input = source();
		input.quote.feeLines = [
			stayLine(),
			{
				...cleaningLine(),
				name: "Long stay credit",
				totalMinor: -1000,
				type: "credit",
			},
		];
		const rows = buildDraftOrderRows(input, contact());

		expect(rows.charges[1]).toMatchObject({
			grossMinor: -1000,
			kind: "discount",
			netMinor: -943,
			rawPayload: { feeSubtype: "credit" },
			taxMinor: -57,
			taxRateBasisPoints: 600,
		});
		// Mirrors the DB checks: only discount rows are negative
		// (signed_amounts_check), and tax is only negative on a negative row
		// (tax_minor_sign_check).
		for (const charge of rows.charges) {
			expect(charge.grossMinor >= 0 || charge.kind === "discount").toBe(true);
			expect(charge.taxMinor >= 0 || charge.grossMinor < 0).toBe(true);
		}
		expect(rows.item.vatMinor).toBe(2547 - 57);
	});

	test("a fee row holding the tourist tax gets no VAT", () => {
		const input = source();
		input.quote.feeLines = [
			stayLine(),
			{
				...cleaningLine(),
				name: "Tourist tax",
				totalMinor: 1400,
				type: "City Tax",
			},
		];
		const rows = buildDraftOrderRows(input, contact());

		expect(rows.charges[1]).toMatchObject({
			kind: "fee",
			netMinor: 1400,
			taxMinor: 0,
			taxRateBasisPoints: null,
		});
		const [, touristTax] = rows.charges;
		if (!touristTax) {
			throw new Error("expected a tourist tax row");
		}
		expect(
			buildInvoiceLine({ ...touristTax, feeSubtype: "City Tax" }),
		).toMatchObject({ productId: "TMT", reasonCode: "M99", vat: 0 });
	});
});

describe("Hostkit payload never carries a VAT row", () => {
	// Mirrors AI-2026-F3255B81: a stay, the municipal tax and a provider VAT
	// line (Hostify `fee_type: "tax"` named VAT). Hostkit applies the 6% VAT
	// itself on the AL line, so the VAT row must not be sent as its own line.
	const vatLine = () => ({ ...cityTaxLine(), name: "VAT", totalMinor: 2700 });

	function stayWithVatRow() {
		const input = source();
		input.quote.feeLines = [stayLine(), cityTaxLine(), vatLine()];
		input.quote.totalMinor = 45_000 + 2800 + 2700;
		return buildDraftOrderRows(input, contact());
	}

	function invoiceLines(rows: ReturnType<typeof buildDraftOrderRows>) {
		return buildChargeInvoiceLines(
			rows.charges.map((charge) => ({
				...charge,
				feeSubtype: feeSubtypeFromRawPayload(charge.rawPayload),
			})),
		);
	}

	test("sends only the housing and municipal tax lines", () => {
		const lines = invoiceLines(stayWithVatRow());

		expect(lines.map((line) => line.productId)).toEqual(["AL", "TMT"]);
		expect(lines.some((line) => line.productId === "IVA")).toBe(false);
		expect(
			lines.some((line) => /\b(vat|iva)\b/i.test(line.customDescription ?? "")),
		).toBe(false);
		// Hostkit's own 6% on the housing line covers the VAT row: 450.00 + 27.00.
		expect(lines[0]).toMatchObject({ price: "450.00", vat: 6 });
		// Municipal tax line unchanged: exempt TMT at its gross.
		expect(lines[1]).toMatchObject({
			price: "28.00",
			reasonCode: "M99",
			type: "I",
			vat: 0,
		});
	});

	test("keeps the customer total and municipal tax unchanged", () => {
		const rows = stayWithVatRow();
		const charged = 45_000 + 2800 + 2700;

		expect(rows.item.totalMinor).toBe(charged);
		expect(rows.item.taxMinor).toBe(2800);
		// The invoice still adds up to what the guest paid.
		expect(
			editableInvoiceLinesTotalMinor(
				invoiceLines(rows).map(toEditableInvoiceLine),
			),
		).toBe(charged);
	});

	test("housing plus municipal tax without a VAT row is unchanged", () => {
		const input = source();
		input.quote.feeLines = [stayLine(), cityTaxLine()];
		input.quote.totalMinor = 45_000 + 2800;
		const rows = buildDraftOrderRows(input, contact());
		const lines = invoiceLines(rows);

		expect(lines).toEqual([
			expect.objectContaining({ price: "424.53", productId: "AL", vat: 6 }),
			expect.objectContaining({ price: "28.00", productId: "TMT", vat: 0 }),
		]);
		expect(rows.item.totalMinor).toBe(47_800);
		expect(
			editableInvoiceLinesTotalMinor(lines.map(toEditableInvoiceLine)),
		).toBe(47_800);
	});

	test("folds a VAT fee subtype row into the housing line, not EXTRAS", () => {
		const input = source();
		input.quote.feeLines = [
			stayLine(),
			cityTaxLine(),
			{ ...cleaningLine(), name: "IVA", totalMinor: 2700, type: "iva" },
		];
		input.quote.totalMinor = 45_000 + 2800 + 2700;
		const lines = invoiceLines(buildDraftOrderRows(input, contact()));

		expect(lines.map((line) => line.productId)).toEqual(["AL", "TMT"]);
		expect(
			editableInvoiceLinesTotalMinor(lines.map(toEditableInvoiceLine)),
		).toBe(50_500);
	});
});

describe("provider VAT rows", () => {
	test("a Hostify tax line named IVA counts as VAT, not municipal tax", () => {
		const input = source();
		input.quote.feeLines = [
			stayLine(),
			cityTaxLine(),
			{ ...cityTaxLine(), name: "IVA 6%", totalMinor: 2700 },
		];
		const rows = buildDraftOrderRows(input, contact());
		const vatRow = rows.charges[2];
		if (!vatRow) {
			throw new Error("expected a VAT row");
		}

		expect(vatRow).toMatchObject({ kind: "tax", taxMinor: 2700 });
		// The stay price is net and the VAT line is its VAT: 27.00, the same VAT
		// Hostkit puts on the invoice (AL 450.00 at 6%), not 25.47 + 27.00.
		expect(rows.item.vatMinor).toBe(2700);
		const lines = buildChargeInvoiceLines(
			rows.charges.map((charge) => ({ ...charge, feeSubtype: "tax" })),
		);
		expect(lines.map((line) => line.productId)).toEqual(["AL", "TMT"]);
	});

	test("a fee row with a VAT subtype is the stay's VAT, not extra VAT", () => {
		const input = source();
		input.quote.feeLines = [
			stayLine(),
			{ ...cleaningLine(), name: "VAT", totalMinor: 1200, type: "vat" },
		];
		const rows = buildDraftOrderRows(input, contact());

		expect(rows.charges[1]).toMatchObject({
			kind: "fee",
			taxMinor: 0,
			taxRateBasisPoints: null,
		});
		// VAT carved out of stay + VAT row (462.00), as on the invoice line.
		expect(rows.item.vatMinor).toBe(inclusiveVatMinor(46_200, 600));
		expect(rows.item.vatMinor).toBe(2615);
	});

	test("spreads a VAT row over the stay and its 6% fees", () => {
		const input = source();
		const stayGross = stayLine().totalMinor;
		const cleaningGross = cleaningLine().totalMinor;
		const vatRowMinor = Math.round((stayGross + cleaningGross) * 0.06);
		input.quote.feeLines = [
			stayLine(),
			cleaningLine(),
			cityTaxLine(),
			{ ...cityTaxLine(), name: "VAT", totalMinor: vatRowMinor },
		];
		input.quote.totalMinor =
			stayGross + cleaningGross + cityTaxLine().totalMinor + vatRowMinor;
		const rows = buildDraftOrderRows(input, contact());
		const lines = buildChargeInvoiceLines(
			rows.charges.map((charge) => ({
				...charge,
				feeSubtype: feeSubtypeFromRawPayload(charge.rawPayload),
			})),
		);

		expect(lines.map((line) => line.productId)).toEqual(["AL", "CF", "TMT"]);
		// Each 6% line is priced at its provider net, not the stay overstated.
		expect(lines[0]?.price).toBe((stayGross / 100).toFixed(2));
		expect(lines[1]?.price).toBe((cleaningGross / 100).toFixed(2));
		expect(
			editableInvoiceLinesTotalMinor(lines.map(toEditableInvoiceLine)),
		).toBe(input.quote.totalMinor);
		// The order's VAT equals the VAT Hostkit computes on the lines.
		const invoiceVatMinor = lines.reduce((sum, line) => {
			const net = Math.round(Number(line.price) * 100);
			return sum + vatInclusiveGrossMinor(net, line.vat * 100) - net;
		}, 0);
		expect(rows.item.vatMinor).toBe(invoiceVatMinor);
		expect(rows.item.vatMinor).toBe(vatRowMinor);
	});

	test("sums VAT rows from their raw payload subtype or explicit subtype", () => {
		const base = { grossMinor: 1000, kind: "fee", name: "Extra", taxMinor: 57 };
		expect(
			sumChargeVatMinor([
				base,
				{
					...base,
					name: "Fee",
					rawPayload: { feeSubtype: "iva" },
					taxMinor: 0,
				},
				{ ...base, feeSubtype: "VAT", taxMinor: 0 },
				{ ...base, kind: "tax", name: "City Tax", taxMinor: 800 },
			]),
		).toBe(57 + 1000 + 1000);
	});
});

describe("allocateProviderVatMinor", () => {
	test("splits in proportion to gross and keeps the exact total", () => {
		expect(
			allocateProviderVatMinor([45_000, 5000, 2800], [600, 600, null], 3000),
		).toEqual({ sharesMinor: [2700, 300, 0], unplacedMinor: 0 });
		const { sharesMinor } = allocateProviderVatMinor(
			[100, 100, 100],
			[600, 600, 600],
			100,
		);
		expect(sharesMinor).toEqual([34, 33, 33]);
	});

	test("skips discounts and exempt rows", () => {
		expect(
			allocateProviderVatMinor([10_000, -1000, 800], [600, 600, 0], 540),
		).toEqual({ sharesMinor: [540, 0, 0], unplacedMinor: 0 });
	});

	test("reports the VAT rows as unplaced without a 6% row", () => {
		expect(allocateProviderVatMinor([800], [null], 600)).toEqual({
			sharesMinor: [0],
			unplacedMinor: 600,
		});
	});
});

describe("provider-supplied inclusive tax", () => {
	test("records whether it agrees with the statutory figure", () => {
		expect(compareProviderVat(45_000, 2547, 600)).toEqual({
			matches: true,
			providerVatMinor: 2547,
			statutoryVatMinor: 2547,
		});
		expect(compareProviderVat(45_000, 2548, 600).matches).toBe(true);
		expect(compareProviderVat(45_000, 2000, 600).matches).toBe(false);

		const input = source();
		input.quote.feeLines = [{ ...stayLine(), inclusiveTaxMinor: 2000 }];
		const rows = buildDraftOrderRows(input, contact());
		expect(rows.charges[0]?.rawPayload).toMatchObject({
			vatCheck: {
				matches: false,
				providerVatMinor: 2000,
				statutoryVatMinor: 2547,
			},
		});
	});

	test("a coupon on such a stay carries no statutory VAT", () => {
		const input = source();
		input.quote.feeLines = [
			{ ...stayLine(), inclusiveTaxMinor: 2000 },
			cleaningLine(),
			cityTaxLine(),
		];
		const rows = buildDraftOrderRows(input, contact());
		expect(stayDiscountVatRateBasisPoints(rows.charges)).toBeNull();

		const { charges, vatMinor } = buildAccommodationItemCharges(
			rows,
			promotion(),
			4500,
		);
		expect(charges.at(-1)).toMatchObject({
			grossMinor: -4500,
			kind: "discount",
			netMinor: -4500,
			taxMinor: 0,
			taxRateBasisPoints: null,
		});
		expect(vatMinor).toBe(2000 + 283);
	});
});

describe("buildAccommodationItemCharges", () => {
	test("nets the coupon VAT at the stay's rate into the item VAT", () => {
		const rows = buildDraftOrderRows(source(), contact());
		expect(stayDiscountVatRateBasisPoints(rows.charges)).toBe(600);

		const { charges, vatMinor } = buildAccommodationItemCharges(
			rows,
			promotion(),
			4500,
		);
		expect(charges).toHaveLength(4);
		expect(charges.at(-1)).toMatchObject({ position: 4, taxMinor: -255 });
		expect(vatMinor).toBe(2575);
	});

	test("leaves the rows alone without a coupon allocation", () => {
		const rows = buildDraftOrderRows(source(), contact());
		expect(buildAccommodationItemCharges(rows, promotion(), 0)).toEqual({
			charges: rows.charges,
			vatMinor: 2830,
		});
		expect(buildAccommodationItemCharges(rows, null, 4500).vatMinor).toBe(2830);
	});

	test("never stores negative item VAT", () => {
		const input = source();
		input.quote.feeLines = [{ ...stayLine(), totalMinor: 1000 }];
		const rows = buildDraftOrderRows(input, contact());
		const fakeRows = {
			...rows,
			charges: rows.charges.map((charge) => ({ ...charge, taxMinor: 0 })),
		};
		const { vatMinor } = buildAccommodationItemCharges(
			fakeRows,
			promotion(),
			900,
		);
		expect(vatMinor).toBe(0);
	});
});

function feeLineAt(index: number) {
	const line = quoteSnapshot().feeLines[index];
	if (!line) {
		throw new Error(`fixture has no fee line ${index}`);
	}
	return { ...line };
}

function stayLine() {
	return feeLineAt(0);
}

function cleaningLine() {
	return feeLineAt(1);
}

function cityTaxLine() {
	return feeLineAt(2);
}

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
