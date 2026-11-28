"""Read and verify WABP compatibility results for a signed candidate."""
import json
import subprocess
import time


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


class CandidateCompatibilityError(RuntimeError):
    def __init__(self, message, report):
        super().__init__(message)
        self.evidence = {"reason": message, "webBuild": report.get("build"), "checkedAt": report.get("at"),
                         "issues": report.get("issues"), "fixtures": [
                             {k: a.get(k) for k in ("viewport", "probes", "languages", "issues", "stage")}
                             for a in report["accounts"] if a["fixture"]]}


def compatibility_snapshot():
    # Only project build identifiers, fixture presence and incident keys from the monitor.
    query = """SELECT jsonb_build_object('image', v->'consoleImage', 'at', v->'checkedAt',
      'build', v->'published', 'tested', v->'testedBuilds', 'offlineAt', v->'suitesCheckedAt',
      'issues', ARRAY(SELECT jsonb_object_keys(v->'issues')),
      'busy', EXISTS(SELECT 1 FROM "BotSetting" WHERE key='whatsappWeb.compatibility.temporaryRuntime.v1'
         OR (key='whatsappWeb.compatibility.lease.v1' AND ("valueJson"->>'until')::bigint > extract(epoch from now())*1000)),
      'accounts', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a->'sessionId',
        'fixture', COALESCE(length(a->>'groupName')>0, false), 'viewport', a->'viewportBuild', 'languages', a->'viewportLanguages',
        'probes', a->'probesBuild', 'stage', a->'issues'->'viewport',
        'issues', ARRAY(SELECT jsonb_object_keys(a->'issues')))), '[]'::jsonb)
        FROM jsonb_array_elements(v->'accounts') a))
      FROM (SELECT "valueJson" AS v FROM "BotSetting" WHERE key='whatsappWeb.compatibility.report.v1') report;"""
    row = subprocess.check_output(["docker", "exec", "-i", "whatsapp-bot-platform-postgres-1", "sh", "-c",
                  'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" '
                  '-d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"'], input=query, text=True, timeout=12)
    return json.loads(row) if row.strip() else {}


def await_baseline(image):
    deadline = time.monotonic() + 90 * 60
    while time.monotonic() < deadline:
        sample = compatibility_snapshot()
        if sample.get("image") == image and sample.get("accounts") and not sample.get("busy"):
            return sample
        time.sleep(20)
    raise RuntimeError("previous console has not finished its live compatibility check")


def qualify_monitor(before, after, require_languages=False):
    """Accept a fresh run only if it exercised the established accounts and resolved test failures."""
    check(after.get("build") in (after.get("tested") or []) and after.get("offlineAt"),
          "candidate has no passing offline result for the published Web build")
    check(not after["issues"], "candidate compatibility suites or monitor setup failed")
    accounts = {a["id"]: a for a in after["accounts"]}
    check(accounts and set(accounts) == {a["id"] for a in before["accounts"]},
          "compatibility account selection changed during qualification")
    check(any(a["fixture"] for a in accounts.values()), "no live group fixture was exercised")
    for previous in before["accounts"]:
        account = accounts[previous["id"]]
        issues = set(account["issues"])
        check(not issues - set(previous["issues"]), "new live compatibility incident on candidate")
        check(not any(i == "viewport" or i.startswith("probe:") for i in issues),
              "live regression persists on candidate")
        if previous["fixture"] or account["fixture"]:
            check(account["fixture"] and account["viewport"] and "viewportSession" not in issues,
                  "fixture group journey could not run on candidate")
            if require_languages:
                check({"en_GB", "pt_PT", "es_ES", "ar_AR"} <= set(account.get("languages") or []),
                      "fixture did not complete the required WhatsApp language journeys")
                check(account.get("probes") and "probeSession" not in issues,
                      "fixture did not return a private-probe report on candidate")
        if any(i.startswith("probe:") for i in previous["issues"]):
            check(account["probes"] and "probeSession" not in issues, "probe repair could not be verified")


def verified_monitor(before, report, require_languages=False):
    try:
        qualify_monitor(before, report, require_languages)
    except RuntimeError as error:
        raise CandidateCompatibilityError(str(error), report) from error
    return {"checkedAt": report["at"], "webBuild": report["build"],
            "fixtureAccounts": sum(bool(a["fixture"]) for a in report["accounts"])}


def await_monitor(before, image, started, require_languages=False):
    deadline = time.monotonic() + 65 * 60
    while time.monotonic() < deadline:
        report = compatibility_snapshot()
        if (report.get("image") == image and not report.get("busy") and report.get("at", 0) >= started and
                (report.get("offlineAt") or 0) >= started):
            return verified_monitor(before, report, require_languages)
        time.sleep(20)
    raise RuntimeError("candidate compatibility monitor did not return a fresh report")


if __name__ == "__main__":
    print(json.dumps(compatibility_snapshot(), separators=(",", ":")))
