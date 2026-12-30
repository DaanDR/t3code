import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { MY_WORK_CONFIG_PATH, parseMyWorkConfig, type MyWorkConfig } from "./myWork.logic";

/** Null until the local config file exists and is read. */
export function useMyWorkConfig(environmentId: EnvironmentId): MyWorkConfig | null {
  const file = useEnvironmentQuery(
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: "/", relativePath: MY_WORK_CONFIG_PATH, allowMissing: true },
    }),
  ).data;
  return file && file.exists !== false ? parseMyWorkConfig(file.contents) : null;
}
