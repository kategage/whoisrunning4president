# Who is running for president?

https://whoisrunning4president.com

Lists everyone who has filed with the FEC to run for president in 2028.

- `index.html` is the whole site. It reads `candidates.json`.
- `scripts/fetch-fec-candidates.mjs` pulls the filings from the FEC and rewrites `candidates.json`.
- `.github/workflows/fec-candidates.yml` runs that script every day and commits the result. To run it by hand, open the Actions tab, choose the workflow, then Run workflow.

The workflow needs a repository secret named `FEC_API_KEY`. Keys are free at https://api.data.gov/signup/.
To switch to another election, change `ELECTION_YEAR` in the script, and "2028" in `index.html`.
