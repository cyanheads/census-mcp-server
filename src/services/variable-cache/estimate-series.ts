/**
 * @fileoverview Census annual estimate series use YEAR instead of a path vintage.
 * @module services/variable-cache/estimate-series
 */

/** The supported annual series, each served at one endpoint for all estimate years. */
export function isEstimateSeries(dataset: string): boolean {
  return dataset.startsWith('timeseries/');
}

/** Base for a registered dataset's data and metadata endpoints. */
export function censusDatasetUrl(dataset: string, year: number): string {
  return `https://api.census.gov/data/${isEstimateSeries(dataset) ? dataset : `${year}/${dataset}`}`;
}

/** SAIPE school district estimates publish SD_NAME in place of NAME. */
export function geographyNameColumn(dataset: string): string {
  return dataset === 'timeseries/poverty/saipe/schdist' ? 'SD_NAME' : 'NAME';
}
