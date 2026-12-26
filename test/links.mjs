// Repo paths that the page and README link to on GitHub. A renamed file would otherwise
// break the link silently; test/links.test.mjs checks each one exists in this checkout.
const REPO_LINK = /https:\/\/github\.com\/chenyiheng162-byte\/tallygate\/(?:blob|tree)\/main\/([^\s)"'<>#]+)/g;

export function repoPaths(text) {
  return [...new Set([...text.matchAll(REPO_LINK)].map((m) => decodeURIComponent(m[1]).replace(/\/$/, '')))];
}

export function missingPaths(text, exists) {
  return repoPaths(text).filter((path) => !exists(path));
}
