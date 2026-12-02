import { test } from "node:test";
import assert from "node:assert/strict";
import { computeOrderMetrics, loadOrders, type Order } from "../src/tools/metrics.js";
import { resolvePaths } from "../src/config.js";

function order(partial: Partial<Order> & Pick<Order, "orderId" | "amount" | "status" | "createdAt">): Order {
  return {
    courseId: "C1",
    courseName: "课程一",
    userId: "u-1",
    channel: "official",
    ...partial,
  };
}

const fixture: Order[] = [
  order({ orderId: "1", amount: 100, status: "paid", createdAt: "2026-11-01T00:00:00Z" }),
  order({ orderId: "2", amount: 200, status: "paid", createdAt: "2026-11-02T00:00:00Z" }),
  order({ orderId: "3", amount: 300, status: "paid", createdAt: "2026-11-03T00:00:00Z" }),
  order({ orderId: "4", amount: 150, status: "refunded", createdAt: "2026-11-04T00:00:00Z" }),
  order({ orderId: "5", amount: 50, status: "pending", createdAt: "2026-11-05T00:00:00Z" }),
];

test("全量窗口：成交额、退款率、客单价", () => {
  const metrics = computeOrderMetrics(fixture, { periodDays: "all", granularity: "day" });
  assert.equal(metrics.currency, "CNY");
  assert.deepEqual(metrics.totals, {
    orders: 5,
    paidOrders: 3,
    refundedOrders: 1,
    pendingOrders: 1,
    paidRevenue: 600,
    refundedAmount: 150,
    refundRate: 0.25,
    avgOrderValue: 200,
  });
  assert.equal(metrics.period.from, "2026-11-01");
  assert.equal(metrics.period.to, "2026-11-05");
  assert.equal(metrics.period.days, 5);
});

test("窗口锚点：以数据中最晚订单为准，不随运行时间漂移", () => {
  const metrics = computeOrderMetrics(fixture, { periodDays: 2 });
  assert.equal(metrics.period.to, "2026-11-05");
  assert.equal(metrics.period.from, "2026-11-04");
  assert.equal(metrics.totals.orders, 2);
  assert.equal(metrics.totals.paidOrders, 0);
  assert.equal(metrics.totals.paidRevenue, 0);
  assert.equal(metrics.totals.refundRate, 1);
  assert.equal(metrics.totals.avgOrderValue, 0);
});

test("按课程过滤，返回课程维度明细", () => {
  const multi: Order[] = [
    ...fixture,
    order({
      orderId: "6",
      courseId: "C2",
      courseName: "课程二",
      amount: 400,
      status: "paid",
      createdAt: "2026-11-05T10:00:00Z",
    }),
  ];
  const metrics = computeOrderMetrics(multi, { courseId: "C2", periodDays: "all" });
  assert.equal(metrics.totals.orders, 1);
  assert.equal(metrics.totals.paidRevenue, 400);
  assert.equal(metrics.byCourse.length, 1);
  assert.equal(metrics.byCourse[0]?.courseId, "C2");
  assert.equal(metrics.byCourse[0]?.refundedOrders, 0);
});

test("按周聚合趋势", () => {
  const metrics = computeOrderMetrics(fixture, { periodDays: "all", granularity: "week" });
  assert.ok(metrics.trend.length >= 1);
  assert.equal(metrics.trend[0]?.bucket, "2026-10-26");
});

test("按月聚合趋势", () => {
  const metrics = computeOrderMetrics(fixture, { periodDays: "all", granularity: "month" });
  assert.deepEqual(metrics.trend, [{ bucket: "2026-11", orders: 5, paidOrders: 3, revenue: 600 }]);
});

test("未知课程抛错并列出可选课程", () => {
  assert.throws(
    () => computeOrderMetrics(fixture, { courseId: "C9" }),
    /unknown_course: C9; known: C1/
  );
});

test("空数据：返回零值而不是 NaN", () => {
  const metrics = computeOrderMetrics([], {});
  assert.equal(metrics.period.from, null);
  assert.equal(metrics.totals.orders, 0);
  assert.equal(metrics.totals.refundRate, 0);
  assert.equal(metrics.totals.avgOrderValue, 0);
  assert.deepEqual(metrics.trend, []);
});

test("非法时间戳抛错", () => {
  assert.throws(
    () => computeOrderMetrics([order({ orderId: "x", amount: 1, status: "paid", createdAt: "not-a-date" })]),
    /invalid_created_at/
  );
});

test("真实订单数据可加载且指标自洽", () => {
  const orders = loadOrders(resolvePaths().ordersFile);
  assert.ok(orders.length >= 30);
  const metrics = computeOrderMetrics(orders, { periodDays: "all" });
  assert.equal(
    metrics.totals.paidOrders + metrics.totals.refundedOrders + metrics.totals.pendingOrders,
    metrics.totals.orders
  );
  assert.ok(metrics.totals.paidRevenue > 0);
});
