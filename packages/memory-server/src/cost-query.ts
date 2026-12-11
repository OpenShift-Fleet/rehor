import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { queryOf } from "./rest-routes.js";
import { parseDecimalInteger, strip } from "./text.js";

export function queryInteger(value: string): bigint {
  return parseDecimalInteger(strip(value), "Expected an integer");
}

const isoDate = z.iso.date();

export function costFilter(request: FastifyRequest, alias: "" | "c" = "") {
  const query = queryOf(request);
  const days = queryInteger(query("days") ?? "30");
  const from = query("from");
  const to = query("to");
  const params: (string | bigint)[] = [];
  const prefix = alias ? `${alias}.` : "";
  const timestamp = `${prefix}timestamp`;
  let where: string;
  if (from && to) {
    where = `${timestamp} >= $1::date AND ${timestamp} < ($2::date + interval '1 day')`;
    params.push(isoDate.parse(from), isoDate.parse(to));
  } else if (from) {
    where = `${timestamp} >= $1::date`;
    params.push(isoDate.parse(from));
  } else if (to) {
    where = `${timestamp} < ($1::date + interval '1 day')`;
    params.push(isoDate.parse(to));
  } else {
    where = `${timestamp} > NOW() - make_interval(days => $1)`;
    params.push(days);
  }

  const instance = query("instance_id");
  if (instance) where += ` AND ${prefix}instance_id = $${params.push(instance)}`;
  return { where, params, resolvedDays: from || to ? 365 : days };
}

// Starlette refuses to serialize NaN or infinity instead of emitting JSON null.
export function finiteNumber(value: number | string | null): number {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error("Non-finite cost aggregate");
  return number;
}
