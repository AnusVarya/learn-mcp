import { describe, expect, it } from "vitest";
import { describeEvents, EVENT_NAMES, EVENTS, orderCreatedData, thresholdReachedData } from "../src/events/definitions";

// What each event carries and how it's described (step 15), with no database.

const order = {
  order_id: "SO-10231",
  order_date: "2026-12-17",
  customer: "Gulshan Mart",
  customer_email: "orders@gulshan.example",
  city: "Karachi",
  lines: [{ product: "Basmati Rice 5kg", quantity: 2, unit_price: 2100, line_total: 4200 }],
  units: 2,
  total: 4200,
};

describe("order.created", () => {
  it("carries four fields, and no email, city or lines", () => {
    expect(orderCreatedData(order)).toEqual({
      order_id: "SO-10231",
      order_date: "2026-12-17",
      customer_name: "Gulshan Mart",
      total: 4200,
    });
  });

  it("cuts a very long customer name instead of failing the order", () => {
    const nameFor = (customer: string) => orderCreatedData({ ...order, customer }).customer_name;
    // 100 characters is the most list_orders' customer filter accepts.
    expect(nameFor("x".repeat(5000))).toBe("x".repeat(100));
    // Never half an emoji, which Postgres can't store as JSON.
    expect(nameFor(`${"x".repeat(99)}🛒 Mart`)).toBe("x".repeat(99));
  });

  it("can be filtered by total, and refuses a filter it doesn't know", () => {
    const { filters } = EVENTS["order.created"];
    expect(filters.safeParse({}).success).toBe(true);
    expect(filters.safeParse({ min_total: 50000 }).success).toBe(true);
    for (const bad of [{ min_total: -1 }, { min_total: "50000" }, { minTotal: 50000 }, { org_id: "another-company" }]) {
      expect(filters.safeParse(bad).success).toBe(false);
    }
  });
});

describe("sales.threshold_reached", () => {
  const reached = { month: "2026-12", total: 1_004_200, threshold: 1_000_000 };

  it("carries the month, its total and the target", () => {
    expect(thresholdReachedData(reached)).toEqual(reached);
    for (const month of ["2026-13", "2026-1", "December"]) {
      expect(() => thresholdReachedData({ ...reached, month })).toThrow();
    }
  });

  it("takes no filters", () => {
    expect(EVENTS["sales.threshold_reached"].filters.safeParse({ threshold: 1 }).success).toBe(false);
  });
});

describe("how the events are described to clients", () => {
  it("gives each one a name, a description, delivery modes and two schemas", () => {
    const described = describeEvents();
    expect(described.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    expect(described.map((e) => e.name)).toEqual(EVENT_NAMES);
    for (const event of described) {
      expect(event.delivery).toEqual(["webhook", "poll"]);
      expect(event.description.length).toBeGreaterThan(50);
      // Unknown filters are refused; new payload fields may be added later.
      expect(event.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(event.payloadSchema).toMatchObject({ type: "object" });
      expect(event.payloadSchema).not.toHaveProperty("additionalProperties");
    }
  });

  it("never has a field that names a company, a user or an email", () => {
    for (const event of describeEvents()) {
      const fields = [...Object.keys(event.inputSchema.properties ?? {}), ...Object.keys(event.payloadSchema.properties ?? {})];
      expect(fields.filter((f) => /org|company|tenant|user|email/i.test(f))).toEqual([]);
    }
  });
});
