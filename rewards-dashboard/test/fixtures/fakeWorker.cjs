// Only loaded by the isolated HTTP test. No Docker or network access from the runner.
const { DockerWorker } = require("../../lib/dockerWorker");
DockerWorker.prototype.cleanup = async function () {};
DockerWorker.prototype.run = async function (job, accounts, config, log, signal) {
  for (const { EMAIL: email } of accounts) {
    const emit = (title, message) =>
      log(`[12:00:00] [${email.split("@")[0]}] [INFO] MAIN [${title}] ${message}`);
    emit("ACCOUNT-START", `Starting account: ${email} | geoLocale: en`);
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (signal.aborted) return false;
      emit("SEARCH", "Progress " + i);
    }
    emit(
      "ACCOUNT-END",
      `Completed account: ${email} | pointsGained=12 | previousBalance=10 | currentBalance=22 | durationSeconds=3`,
    );
  }
  return true;
};
