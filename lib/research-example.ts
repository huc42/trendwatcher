import hrtech from "../examples/hrtech-europe.json";
import { hrtechExampleId } from "./routes";
import { ResearchSchema } from "./types";

const report = ResearchSchema.parse(hrtech);

export function findResearchExample(id: string) {
  return id === hrtechExampleId ? report : null;
}
