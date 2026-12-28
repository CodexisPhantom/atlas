import type { Capability } from "../capabilities/types";
import { listCalendarEvents, parseCalendarEventRange } from "./events";

/** Read-only calendar tools over the mirror. Creating events is a proposal type added later. */
export function createCalendarCapability(): Capability {
  return {
    name: "calendar",
    tools: ({ db, userId }) => [
      {
        definition: {
          name: "list_events",
          description:
            "List mirrored calendar events overlapping a period. Reads only the local mirror, " +
            "never the calendar provider. The period is half-open: start is inclusive, end is " +
            "exclusive. For one day, pass that date as start and the next date as end. " +
            "Times are ISO 8601. Cancelled events are omitted. The result sets truncated " +
            "when more events overlap than one query returns.",
          parameters: {
            type: "object",
            properties: {
              start: {
                type: "string",
                description:
                  "ISO 8601 date or date-time, inclusive, for example 2026-11-12 or 2026-11-12T00:00:00Z",
              },
              end: {
                type: "string",
                description:
                  "ISO 8601 date or date-time, exclusive, for example 2026-11-13 or 2026-11-13T00:00:00Z",
              },
            },
            required: ["start", "end"],
          },
        },
        async run(args) {
          const range = parseCalendarEventRange(args.start, args.end);
          if ("error" in range) return { error: range.error };
          return listCalendarEvents(db, userId, range);
        },
      },
    ],
  };
}
