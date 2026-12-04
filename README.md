# h1b-data-mcp

Ask Claude, ChatGPT, Cursor or any MCP client questions about H-1B sponsors and salaries, answered from the U.S. Department of Labor's public LCA disclosure data **on your own machine**.

```
You:     Does Google sponsor H-1B, and what does it pay software engineers?
Claude:  [get_sponsor] Google LLC filed 3,058 Labor Condition Applications in
         FY2026 (through March 2026), 99.1% certified. Median offered wage for
         "Software Engineer" across 1,772 certified filings: $193,000.

You:     I have a $140k offer for a data engineer job in Austin. Is that low?
Claude:  [compare_salary] $140,000 is higher than 48% of 107 comparable
         certified LCA filings for data engineer roles in Austin, TX
         (median $142,500, middle half $118,513 to $163,550).
```

(Real output from the FY2026 Q2 file. Your numbers depend on which files you load.)

There are two servers in this repo:

| | `local-server/` | `hosted-server/` |
|---|---|---|
| What it answers | Sponsor history, wage percentiles, salary comparison, individual LCA filings | Live job listings from H-1B sponsoring employers |
| Data | DOL files you download and load yourself | The [H1BVisaJobs.com](https://h1bvisajobs.com) public API |
| Runs | On your machine, over stdio, read-only, no network calls | Remote HTTP endpoint at `https://mcp.h1bvisajobs.com/mcp` |
| Account needed | None | None for the 5-result preview; an API key for full search |

## Quick start (local server)

You need Node.js 22.13 or newer and Python 3.10 or newer.

```bash
git clone https://github.com/balajiingole77/h1b-data-mcp.git
cd h1b-data-mcp

# 1. Get the data (about 200-300 MB per file, see the next section)
mkdir -p data/raw
curl -L -o data/raw/LCA_Disclosure_Data_FY2026_Q4.xlsx \
  https://www.dol.gov/media/LCA_Disclosure_Data_FY2026_Q4.xlsx

# 2. Load it into SQLite (a few minutes per file)
python -m pip install -r loader/requirements.txt
python loader/load_lca.py data/raw/*.xlsx

# 3. Build the MCP server
cd local-server && npm install && npm run build && cd ..
```

Then connect it to your AI tool (paths must be absolute):

**Claude Code**

```bash
claude mcp add h1b-lca -e H1B_DB_PATH="$PWD/data/h1b.sqlite" -- node "$PWD/local-server/dist/index.js"
```

**Claude Desktop, Cursor, and other clients with a JSON config** (`claude_desktop_config.json`, `.cursor/mcp.json`, ...)

```json
{
  "mcpServers": {
    "h1b-lca": {
      "command": "node",
      "args": ["/absolute/path/to/h1b-data-mcp/local-server/dist/index.js"],
      "env": { "H1B_DB_PATH": "/absolute/path/to/h1b-data-mcp/data/h1b.sqlite" }
    }
  }
}
```

Restart the client, then ask something like "Which companies in Texas filed the most H-1B LCAs?"

## Downloading the data from the government

All data comes from the **Office of Foreign Labor Certification (OFLC)** at the U.S. Department of Labor. It is public and free, and no account is needed.

1. Open the OFLC **Performance Data** page: <https://www.dol.gov/agencies/eta/foreign-labor/performance>
2. Find the table titled **"LCA Programs (H-1B, H-1B1, E-3)"**.
3. Download the **LCA Disclosure Data** `.xlsx` file(s) for the fiscal years you want into `data/raw/`.
4. Optional: download the **record layout** PDF next to each file. It defines every column.

Things to know before you download:

- **Fiscal years run October 1 to September 30.** FY2026 is Oct 1, 2025 to Sep 30, 2026.
- **Files are cumulative within a fiscal year.** The Q4 file contains everything in Q1-Q3 with updated case statuses. For a finished year you only need its Q4 (or annual) file. For the current year, the latest quarter is enough. If you load several quarters anyway, the loader keeps the newest version of each case, in whatever order you load them.
- **Format is Excel (`.xlsx`).** DOL does not publish CSV. Expect roughly 100-300 MB and 0.5 to 1 million rows per year.
- **Direct links** follow this pattern for recent files (check the page if one 404s, DOL moves files between `/media/` and `/sites/dolgov/files/ETA/oflc/pdfs/`):
  ```
  https://www.dol.gov/media/LCA_Disclosure_Data_FY2026_Q4.xlsx
  https://www.dol.gov/media/LCA_Disclosure_Data_FY2026_Q3.xlsx
  ```
  Older years are under "Disclosure Data" for each fiscal year on the same page.
- **Windows PowerShell** equivalent of the curl command:
  ```powershell
  Invoke-WebRequest -Uri https://www.dol.gov/media/LCA_Disclosure_Data_FY2026_Q4.xlsx -OutFile data\raw\LCA_Disclosure_Data_FY2026_Q4.xlsx
  ```
  If the server refuses a scripted download, use your browser instead.
- **New data arrives quarterly.** Re-download the latest file and run the loader again. Already-loaded files are skipped; changed cases are updated.

### Supported files

| File | Supported |
|---|---|
| `LCA_Disclosure_Data_FY2020_Q1.xlsx` and later | Yes |
| `H-1B_Disclosure_Data_FY2019.xlsx` | Yes (first worksite of each filing) |
| FY2018 and earlier | Not yet: column names differ. The loader lists the missing columns and stops instead of guessing. PRs welcome. |
| `LCA_Appendix_A_*.xlsx`, `LCA_Worksites_*.xlsx` | Not loaded (additional worksites) |
| PERM (green card) disclosure files | Not loaded yet |

### Related government data this repo does not use

- **USCIS H-1B Employer Data Hub** (<https://www.uscis.gov/tools/reports-and-studies/h-1b-employer-data-hub>): petition approvals and denials by employer. That is the step after the LCA and a different dataset.
- **DOL wage levels** (FLAG system, <https://flag.dol.gov/>): the prevailing wage tables that LCA wage levels I-IV are based on.

## Loader reference

```bash
python loader/load_lca.py data/raw/*.xlsx              # load; skips files already loaded
python loader/load_lca.py data/raw/FILE.xlsx --dry-run  # check columns, parse 2,000 rows, write nothing
python loader/load_lca.py data/raw/FILE.xlsx --force    # reload a file
python loader/load_lca.py FILE.xlsx --db other.sqlite   # or set H1B_DB_PATH
```

- **Safe to re-run.** Rows are upserted by case number. A newer file always wins over an older one.
- **Checkpointed.** Progress is committed every 20,000 rows. An interrupted file is reloaded from the start next time, which is harmless.
- **Fails loudly.** Missing required columns, or more than 5% of a file's rows unusable, stops the run with exit code 1.
- **Prints a manifest** (files and rows read, written, skipped, and wages excluded) as JSON. The same numbers are stored in the `load_manifest` table and returned by the `dataset_info` tool.

## Tools (local server)

| Tool | Answers |
|---|---|
| `dataset_info` | Which fiscal years and files are loaded and when, plus row counts |
| `search_sponsors` | "Does X sponsor H-1B?", "Top sponsors in Texas" |
| `get_sponsor` | One employer's filings by year, top job titles with median wage, top worksites, wage levels, H-1B-dependent and willful-violator flags |
| `wage_stats` | Offered-wage p10 to p90 for a job title, SOC code or employer, by state, city and year, with prevailing wage per level |
| `compare_salary` | Percentile of a given salary among comparable certified filings |
| `search_cases` | Individual filings, newest first |

## What the numbers mean (and don't)

- An **LCA** (Labor Condition Application) is what an employer files with DOL **before** an H-1B petition. "Certified" means DOL certified the LCA. It does **not** mean USCIS approved a visa. One LCA can cover several workers, and many certified LCAs are never used.
- **Wages** are the offered wage the employer wrote on the LCA (the low end when a range is given), converted to a yearly amount (hourly x 2080, weekly x 52, bi-weekly x 26, monthly x 12). Yearly values under $15,000 or over $2,000,000 (almost always an hourly rate mislabeled as yearly) are kept in the data but left out of wage statistics. The loader reports how many.
- Wage statistics use **certified, full-time** filings only, unless you ask for part-time too.
- Only each filing's **primary worksite** is included.
- Employer names are grouped by a normalized name ("Acme Widgets, Inc." and "ACME WIDGETS INC" are the same; "Acme Widgets East" is not). Subsidiaries are separate employers, as in the source data.
- Every tool response includes these caveats and the source, so your AI assistant can repeat them.

This is not legal advice. It is not affiliated with or endorsed by the U.S. Department of Labor or USCIS.

## Privacy

The DOL files include names, emails and phone numbers of employer contacts, attorneys and form preparers. **The loader never reads those columns**, so they never reach the database or your AI assistant. Also not stored: employer phone numbers, street addresses and FEIN. Law firm business names are kept. The mapping is in `loader/load_lca.py` (`ALIASES`), and a test checks that none of this data reaches the database.

The local server opens the database read-only and makes no network requests.

## Hosted job-search server

`hosted-server/` is the code that runs at `https://mcp.h1bvisajobs.com/mcp`. It is a stateless proxy to the H1BVisaJobs public API: it holds no database and no credentials, and forwards the caller's own API key. Use it to search live job listings from H-1B sponsoring employers:

```bash
claude mcp add --transport http h1bvisajobs https://mcp.h1bvisajobs.com/mcp
```

`search_jobs_preview` works without a key (5 results per search). Other tools need an API key from <https://h1bvisajobs.com/api-docs>, sent as `Authorization: Bearer <key>`. See [hosted-server/README.md](hosted-server/README.md) for other clients and self-hosting.

## Repository layout

```
schema/lca.sql          SQLite schema shared by loader and server
loader/load_lca.py      DOL .xlsx -> SQLite (Python, openpyxl)
loader/test_load_lca.py
local-server/           stdio MCP server over the SQLite file (TypeScript, node:sqlite)
hosted-server/          remote MCP proxy for H1BVisaJobs job search (TypeScript)
data/                   your downloads and database (git-ignored)
```

## Development

```bash
python -m unittest discover -s loader            # loader tests (builds small fake .xlsx files)
cd local-server && npm test && npm run build     # server tests
cd hosted-server && npm test && npm run build
```

Issues and pull requests are welcome, especially support for FY2018 and earlier layouts, Appendix A worksites, and PERM data.

## License

Code: [MIT](LICENSE). The DOL data is a work of the U.S. federal government and is in the public domain in the United States (17 U.S.C. 105). This repository contains no data; you download it yourself.
