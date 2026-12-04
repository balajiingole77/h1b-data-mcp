# Security

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on the Security tab of this repository, not in a public issue.

Design notes:

- The local server opens its SQLite database read-only and makes no network requests.
- The hosted server stores no credentials. It forwards the caller's own API key to the H1BVisaJobs API for each request and keeps nothing.
- This repository contains no secrets, API keys or data. Configuration goes in environment variables (`hosted-server/env.example` lists the names). `.env` files are git-ignored.
- The loader does not read personal contact columns (names, emails, phones) from DOL files. See "Privacy" in the README.
