# jira-sheets

Pull the November Epics and Feats from the Panacea AI project plan, then round-trip a write to Jira.

Plan page: [Panacea AI — Nov 2026 Project Plan](https://confluence.eng.nutanix.com:8443/spaces/DEVEX/pages/611030273/Panacea+AI+%E2%80%94+Nov+2026+Project+Plan)

The Jira token is read from `/home/rakeshkumar.r/jira_sheets_key`, or from `JIRA_TOKEN`. The Confluence token is read from `CONFLUENCE_PERSONAL_TOKEN`, or from `~/.cursor/mcp.json`. Neither token is written into this repo.

```bash
python3 jira_sheets.py pull
python3 jira_sheets.py push --key FEAT-20512          # dry run
python3 jira_sheets.py roundtrip --key FEAT-20512     # push, pull, delete
```

`pull` writes `sheets/november_2026.csv` and `sheets/november_2026.json`. `push --apply` stores that row on the Jira issue property `jira-sheets`. `roundtrip` proves push and pull, then removes the property.
