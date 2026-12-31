/**
 * @fileoverview How the Census time series datasets are addressed. Each is served at one endpoint
 * for every year. The annual estimate series pick a year with a YEAR predicate, and the Quarterly
 * Workforce Indicators pick quarters with `time`.
 * @module services/variable-cache/estimate-series
 */

/** Quarterly Workforce Indicators by sex and age. */
export function isWorkforceDataset(dataset: string): boolean {
  return dataset === 'timeseries/qwi/sa';
}

/** One endpoint serves every year, so no request path carries a vintage. */
function hasVersionlessEndpoint(dataset: string): boolean {
  return dataset.startsWith('timeseries/');
}

/** The annual series that select an estimate year with a YEAR predicate. */
export function isEstimateSeries(dataset: string): boolean {
  return hasVersionlessEndpoint(dataset) && !isWorkforceDataset(dataset);
}

/** Base for a registered dataset's data and metadata endpoints. */
export function censusDatasetUrl(dataset: string, year: number): string {
  return `https://api.census.gov/data/${hasVersionlessEndpoint(dataset) ? dataset : `${year}/${dataset}`}`;
}

/**
 * The column that names each row. SAIPE school district estimates publish SD_NAME in place of NAME,
 * and the Quarterly Workforce Indicators publish no name at all.
 */
export function geographyNameColumn(dataset: string): string | undefined {
  if (isWorkforceDataset(dataset)) return;
  return dataset === 'timeseries/poverty/saipe/schdist' ? 'SD_NAME' : 'NAME';
}
