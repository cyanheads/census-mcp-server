#!/usr/bin/env node
/**
 * @fileoverview census-mcp-server MCP server entry point.
 * Registers all Census Bureau tools and initializes domain services.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from './config/server-config.js';
import { allToolDefinitions } from './mcp-server/tools/definitions/index.js';
import { initCensusApiService } from './services/census-api/census-api-service.js';
import { initGeographyService } from './services/geography/geography-service.js';
import { initVariableCacheService } from './services/variable-cache/variable-cache-service.js';

await createApp({
  name: 'census-mcp-server',
  title: 'census-mcp-server',
  tools: allToolDefinitions,
  skills: 'skills',
  instructions:
    'US Census Bureau data server. Recommended workflow:\n1. census_list_datasets — discover available datasets and their years\n2. census_search_variables — find variable codes from human-readable concepts\n3. census_resolve_geography — convert place names to FIPS codes (it names no district, urban area, or American Indian area: census_query_data with geography_fips "*" lists those)\n4. census_query_data — retrieve estimates for one geography, a comma-separated list of them, or every one at a level. Use years to compare vintages, sort_by to order categories within each geography and year, and tract_match for land overlaps between 2010 and 2020 tracts\n5. census_compare_geographies — rank and compare across many geographies, optionally selecting by GEOID or full geography_name\nCENSUS_API_KEY is required for data queries (census_query_data, census_compare_geographies) except on pep/subcounty, pep/components, bps and eits/* and for census_list_predicate_values on a dimension it enumerates against the data endpoint; this includes nonemp NAICS in 1997–2007 (pass geography_level: "state"). Dictionary lists such as current NAICS and POPGROUP work without a key, unchecked against published rows. PERIOD on eits/* (monthly and quarterly indicators such as housing starts and retail sales) also needs no key and is read from the published file. Dataset discovery, variable search and lookup, geography resolution, and geography listing work without a key.',
  sessionMode: 'stateless',
  landing: { requireAuth: false },
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  setup() {
    // Parsed here, after createApp() has loaded .env, so a malformed CENSUS_* value stops startup
    // with the configuration banner naming it instead of failing tools at call time. Its schema
    // extends the discovery one, so this covers every variable; the input schemas read the result.
    getServerConfig();
    initCensusApiService();
    initVariableCacheService();
    initGeographyService();
  },
});
