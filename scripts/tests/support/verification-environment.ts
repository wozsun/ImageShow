const scenarioSelectorEnvironmentVariables = new Set([
  "IMAGESHOW_DATABASE_SCENARIO",
  "IMAGESHOW_STORAGE_INGESTION_SCENARIO",
  "IMAGESHOW_WEB_QUEUE_SCENARIO"
]);

export function completeVerificationEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const completeEnvironment = { ...environment };
  for (const variable of Object.keys(completeEnvironment)) {
    const name = process.platform === "win32" ? variable.toUpperCase() : variable;
    if (scenarioSelectorEnvironmentVariables.has(name)) delete completeEnvironment[variable];
  }
  return completeEnvironment;
}
