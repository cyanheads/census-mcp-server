/**
 * @fileoverview Input for scalar and repeated-value predicates on census_query_data.
 * @module mcp-server/tools/query-predicate-schema
 */

import { z } from '@cyanheads/mcp-ts-core';
import { activeDiscoveryConfig } from '@/config/server-config.js';

const scalar = z.string();
const list = z
  .array(
    z
      .string()
      .regex(/^(?!\s*\*\s*$)\s*\S[\s\S]*$/, 'List elements must be nonblank codes other than "*".'),
  )
  .min(1)
  .max(100);
const predicateValue = z.union([scalar, list]);
const { anyOf } = z.toJSONSchema(predicateValue);

/** Validate and advertise the list form only after the server config is loaded. */
export function queryPredicateSchema(description: string) {
  const value = z
    .unknown()
    .check((payload) => {
      if (!activeDiscoveryConfig().predicateLists && typeof payload.value !== 'string') {
        payload.issues.push({ code: 'invalid_type', expected: 'string', input: payload.value });
      }
    })
    .pipe(predicateValue);

  // Zod resolves lazy schemas at definition time. Read the switch on every parse and emission,
  // after setup has loaded it, and project the same constraints the union enforces.
  return z
    .record(z.string(), value)
    .optional()
    .meta({
      get description() {
        return activeDiscoveryConfig().predicateLists
          ? `${description} Pass an array of 1–100 codes to return the published combinations of those values. Each row identifies its selected code in record, and the notice names each listed code no row came back for: the Census API leaves out a code it publishes nothing for rather than erroring. A comma in a string stays part of that one value.`
          : description;
      },
      get additionalProperties() {
        return activeDiscoveryConfig().predicateLists ? { anyOf } : { type: 'string' };
      },
    });
}
