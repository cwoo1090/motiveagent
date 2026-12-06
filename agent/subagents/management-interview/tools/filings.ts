import { defineDynamic } from "eve/tools";
import { readFiling, searchFilings } from "@agent/tools/filings";
import { env } from "@shared/environment";

export default defineDynamic(() =>
  env.DART_API_KEY
    ? { search_filings: searchFilings, read_filing: readFiling }
    : null
);
