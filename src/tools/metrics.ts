import fs from "node:fs";
import { tool } from "langchain";
import { z } from "zod";
import { logEvent } from "../observability/logger.js";

export type OrderStatus = "paid" | "refunded" | "pending";

export interface Order {
  orderId: string;
  courseId: string;
  courseName: string;
  userId: string;
  amount: number;
  status: OrderStatus;
  channel: string;
  /** ISO 8601 时间戳，例如 `2026-11-03T09:12:00Z` */
  createdAt: string;
}

export type Granularity = "day" | "week" | "month";

export interface MetricsOptions {
  courseId?: string;
  /** 回看天数；`"all"` 表示全部数据 */
  periodDays?: number | "all";
  granularity?: Granularity;
}

export interface Totals {
  orders: number;
  paidOrders: number;
  refundedOrders: number;
  pendingOrders: number;
  paidRevenue: number;
  refundedAmount: number;
  /** 退款单数 / (成交单数 + 退款单数)，0 表示分母为 0 */
  refundRate: number;
  avgOrderValue: number;
}

export interface CourseBreakdown {
  courseId: string;
  courseName: string;
  orders: number;
  paidOrders: number;
  refundedOrders: number;
  revenue: number;
  refundRate: number;
}

export interface ChannelBreakdown {
  channel: string;
  orders: number;
  revenue: number;
}

export interface TrendPoint {
  bucket: string;
  orders: number;
  paidOrders: number;
  revenue: number;
}

export interface OrderMetrics {
  currency: "CNY";
  period: {
    /** 区间起点（含），"all" 时为数据最早一天 */
    from: string | null;
    /** 区间终点（含），以数据中最晚订单为锚点，保证结果不随运行时间漂移 */
    to: string | null;
    days: number;
  };
  totals: Totals;
  byCourse: CourseBreakdown[];
  byChannel: ChannelBreakdown[];
  trend: TrendPoint[];
}

const DAY_MS = 86_400_000;

function toDate(iso: string): Date {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`invalid_created_at: ${iso}`);
  }
  return date;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function emptyTotals(): Totals {
  return {
    orders: 0,
    paidOrders: 0,
    refundedOrders: 0,
    pendingOrders: 0,
    paidRevenue: 0,
    refundedAmount: 0,
    refundRate: 0,
    avgOrderValue: 0,
  };
}

function bucketKey(iso: string, granularity: Granularity): string {
  const date = toDate(iso);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  if (granularity === "month") return `${year}-${month}`;
  if (granularity === "day") {
    return `${year}-${month}-${String(date.getUTCDate()).padStart(2, "0")}`;
  }
  // ISO 周：以周一为起点
  const monday = new Date(Date.UTC(year, date.getUTCMonth(), date.getUTCDate()));
  const weekday = (monday.getUTCDay() + 6) % 7;
  monday.setUTCDate(monday.getUTCDate() - weekday);
  return `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(
    monday.getUTCDate()
  ).padStart(2, "0")}`;
}

/**
 * 计算订单指标。
 *
 * 纯函数：相同输入永远得到相同输出，便于单元测试与复盘。
 * 时间窗口以数据中最晚订单为锚点，而不是系统当前时间——否则同一份数据
 * 在不同日期跑出来的数字会不一样。
 */
export function computeOrderMetrics(orders: Order[], options: MetricsOptions = {}): OrderMetrics {
  const granularity = options.granularity ?? "week";
  const periodDays = options.periodDays ?? 30;

  if (orders.length === 0) {
    return {
      currency: "CNY",
      period: { from: null, to: null, days: 0 },
      totals: emptyTotals(),
      byCourse: [],
      byChannel: [],
      trend: [],
    };
  }

  if (options.courseId) {
    const known = [...new Set(orders.map((order) => order.courseId))].sort();
    if (!known.includes(options.courseId)) {
      throw new Error(`unknown_course: ${options.courseId}; known: ${known.join(", ")}`);
    }
  }

  const anchor = new Date(Math.max(...orders.map((order) => toDate(order.createdAt).getTime())));
  const earliest = new Date(Math.min(...orders.map((order) => toDate(order.createdAt).getTime())));

  const from =
    periodDays === "all"
      ? earliest
      : new Date(anchor.getTime() - (periodDays - 1) * DAY_MS);

  const scoped = orders.filter((order) => {
    if (options.courseId && order.courseId !== options.courseId) return false;
    const createdAt = toDate(order.createdAt).getTime();
    return createdAt >= from.getTime() && createdAt <= anchor.getTime();
  });

  const totals = emptyTotals();
  const courseMap = new Map<string, CourseBreakdown>();
  const channelMap = new Map<string, ChannelBreakdown>();
  const trendMap = new Map<string, TrendPoint>();

  for (const order of scoped) {
    totals.orders += 1;
    const isPaid = order.status === "paid";
    const isRefunded = order.status === "refunded";
    if (isPaid) {
      totals.paidOrders += 1;
      totals.paidRevenue += order.amount;
    } else if (isRefunded) {
      totals.refundedOrders += 1;
      totals.refundedAmount += order.amount;
    } else {
      totals.pendingOrders += 1;
    }

    const courseKey = order.courseId;
    const course =
      courseMap.get(courseKey) ??
      ({
        courseId: order.courseId,
        courseName: order.courseName,
        orders: 0,
        paidOrders: 0,
        refundedOrders: 0,
        revenue: 0,
        refundRate: 0,
      } satisfies CourseBreakdown);
    course.orders += 1;
    if (isPaid) {
      course.paidOrders += 1;
      course.revenue += order.amount;
    } else if (isRefunded) {
      course.refundedOrders += 1;
    }
    courseMap.set(courseKey, course);

    const channel =
      channelMap.get(order.channel) ??
      ({ channel: order.channel, orders: 0, revenue: 0 } satisfies ChannelBreakdown);
    channel.orders += 1;
    if (isPaid) channel.revenue += order.amount;
    channelMap.set(order.channel, channel);

    const key = bucketKey(order.createdAt, granularity);
    const point =
      trendMap.get(key) ?? ({ bucket: key, orders: 0, paidOrders: 0, revenue: 0 } satisfies TrendPoint);
    point.orders += 1;
    if (isPaid) {
      point.paidOrders += 1;
      point.revenue += order.amount;
    }
    trendMap.set(key, point);
  }

  const settled = totals.paidOrders + totals.refundedOrders;
  totals.paidRevenue = round(totals.paidRevenue);
  totals.refundedAmount = round(totals.refundedAmount);
  totals.refundRate = settled === 0 ? 0 : round(totals.refundedOrders / settled, 4);
  totals.avgOrderValue = totals.paidOrders === 0 ? 0 : round(totals.paidRevenue / totals.paidOrders);

  const byCourse = [...courseMap.values()]
    .map((course) => {
      const settledForCourse = course.paidOrders + course.refundedOrders;
      return {
        ...course,
        revenue: round(course.revenue),
        refundRate: settledForCourse === 0 ? 0 : round(course.refundedOrders / settledForCourse, 4),
      };
    })
    .sort((a, b) => b.revenue - a.revenue || a.courseId.localeCompare(b.courseId));

  const byChannel = [...channelMap.values()]
    .map((channel) => ({ ...channel, revenue: round(channel.revenue) }))
    .sort((a, b) => b.revenue - a.revenue || a.channel.localeCompare(b.channel));

  const trend = [...trendMap.values()]
    .map((point) => ({ ...point, revenue: round(point.revenue) }))
    .sort((a, b) => a.bucket.localeCompare(b.bucket));

  return {
    currency: "CNY",
    period: {
      from: from.toISOString().slice(0, 10),
      to: anchor.toISOString().slice(0, 10),
      days: periodDays === "all" ? Math.round((anchor.getTime() - earliest.getTime()) / DAY_MS) + 1 : periodDays,
    },
    totals,
    byCourse,
    byChannel,
    trend,
  };
}

export function loadOrders(ordersFile: string): Order[] {
  const raw = fs.readFileSync(ordersFile, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`orders_file_not_array: ${ordersFile}`);
  }
  return parsed as Order[];
}

/** 业务工具：读取订单数据并计算运营指标。 */
export function createGetOrderMetricsTool(ordersFile: string) {
  return tool(
    async (input: { courseId?: string; periodDays?: number | "all"; granularity?: Granularity }) => {
      const orders = loadOrders(ordersFile);
      let metrics: OrderMetrics;
      try {
        metrics = computeOrderMetrics(orders, {
          courseId: input.courseId,
          periodDays: input.periodDays ?? 30,
          granularity: input.granularity ?? "week",
        });
      } catch (error) {
        // 可预期的业务错误（如课程不存在）作为结果返回，让模型据此修正参数，
        // 而不是抛异常导致整轮运行中断
        const message = error instanceof Error ? error.message : String(error);
        logEvent("tool.get_order_metrics.rejected", { courseId: input.courseId ?? null, reason: message });
        return { error: message, hint: "请检查 courseId 是否存在；不传 courseId 表示全部课程。" };
      }
      logEvent("tool.get_order_metrics", {
        courseId: input.courseId ?? null,
        periodDays: input.periodDays ?? 30,
        granularity: input.granularity ?? "week",
        orders: metrics.totals.orders,
      });
      return metrics;
    },
    {
      name: "get_order_metrics",
      description:
        "读取本地订单数据并计算运营指标：成交额、退款率、客单价、分课程/分渠道构成与时序趋势。" +
        "时间窗口以数据中最晚订单为锚点，保证同一份数据多次查询结果一致。",
      schema: z.object({
        courseId: z.string().optional().describe("课程 ID，例如 CRS-103；不传表示全部课程"),
        periodDays: z
          .union([z.number().int().min(1).max(365), z.literal("all")])
          .default(30)
          .describe("回看天数，默认 30；传 all 表示全部数据"),
        granularity: z
          .enum(["day", "week", "month"])
          .default("week")
          .describe("趋势聚合粒度，默认按周"),
      }),
    }
  );
}
