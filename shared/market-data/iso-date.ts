import { z } from "zod";

// Keep the standard date format on the model wire. Zod still checks the full
// calendar-date pattern at tool admission, including month lengths/leap years.
export const isoDateInput = z.iso.date().meta({ pattern: undefined });
