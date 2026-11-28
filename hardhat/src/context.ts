import { execFileSync } from "node:child_process";
import type { Context } from "./action/config.js";
import { fromEnv } from "./action/github.js";

const git = (root: string, ...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
  } catch {
    return "";
  }
};

// "git@github.com:acme/vault.git" or "https://gitlab.com/acme/vault" to "acme/vault".
export function repositoryName(remote: string) {
  const m = /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return m?.[1];
}

// Labels the run in the console: the repository, branch and commit it came from. The commit is sent only
// when the project's files match it, because the check runs what is on disk.
export function runContext(root: string, env: NodeJS.ProcessEnv): Context {
  if (env.GITHUB_ACTIONS === "true") {
    const gh = fromEnv(env, "");
    return {
      ...(gh.repository ? { repository: gh.repository } : {}),
      ...(gh.ref ? { ref: gh.ref } : {}),
      ...(/^[0-9a-f]{7,64}$/.test(gh.sha) ? { sha: gh.sha } : {}),
      ...(gh.pullRequest !== null ? { pullRequest: gh.pullRequest } : {}),
      ...(gh.runUrl ? { runUrl: gh.runUrl } : {}),
    };
  }
  const sha = git(root, "rev-parse", "HEAD");
  if (!sha) return {};
  const repository = repositoryName(git(root, "remote", "get-url", "origin"));
  const ref = git(root, "branch", "--show-current");
  const clean = git(root, "status", "--porcelain", "--", ".") === "";
  return {
    ...(repository ? { repository } : {}),
    ...(ref ? { ref } : {}),
    ...(clean && /^[0-9a-f]{40,64}$/.test(sha) ? { sha } : {}),
  };
}
