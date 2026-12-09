# Security

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on the Security tab of this repository, not in a public issue.

Design notes:

- The local server opens its SQLite database read-only and makes no network requests.
- This repository contains no secrets, API keys or data. `.env` files are git-ignored.
- The hosted job-search server at `https://h1bvisajobs.com/mcp` is run by H1BVisaJobs and is not part of this repository. Report issues with it to support@h1bvisajobs.com.
- The loader does not read personal contact columns (names, emails, phones) from DOL files. See "Privacy" in the README.
