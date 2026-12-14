---
name: pa-kb
description: The user's personal knowledge base, built from this account's earlier tasks (people, products, stores, websites and apps, procedures, pitfalls, facts). Use it before redoing something that may have been done before, when the user refers to earlier work, or when a script or terminal needs that knowledge; send the knowledge maintainer a proposal when something in it is wrong or a task found something the record will not show.
---

# Personal knowledge base

The knowledge base is kept by the account's knowledge maintainer from finished tasks. Every claim has sources (a task, a file in its directory, or a page it opened, with the exact words). You cannot edit it; the files under `kb/` in the workspace are a generated copy (`kb/INDEX.md` lists every node by domain, `kb/wiki/` holds checked quick references).

## Reading

Prefer the pa_task_kb tools when they are available (kb_search, kb_get, kb_neighbors, kb_source). From a terminal or script:

```bash
python3 {{cliPath}} search Costco returns          # nodes by relevance
python3 {{cliPath}} get <node id>                    # claims, sources, links, pending corrections
python3 {{cliPath}} neighbors <node id> --depth 2
python3 {{cliPath}} source <source id>               # the evidence, and whether it is still current
```

## Shared knowledge bases

The person may also belong to shared knowledge bases kept with other people (a family, a project). Searches and reads cover them too, and each result names its library; `python3 {{cliPath}} libraries` lists them with their rules. Only quotes of a shared claim's sources are kept, with who contributed them. When the user asks to record something in a shared library by name, propose type add with `"library": "<its name>"`; otherwise the maintainer decides after the task what is shared.

How far to trust a claim: user_said > observed > inferred. recheck=true (prices, hours, availability, or past its verify date) and nodes with pending corrections must be checked again before use. Family members' records in the family knowledge base (pa_kb) take precedence.

## Proposing

The maintainer reads every finished task by itself, so do not report routine results. Propose only:

- **add**: something worth reusing that the task record will not show (the wording of a policy you read, a pitfall and how you got past it);
- **correct**: a claim differs from what you see now;
- **outdated**: a procedure, link or arrangement no longer works;
- **wrong**: the user corrected it.

```bash
python3 {{cliPath}} propose '{"type":"correct","task":"<this task id>","target":"<node or claim id>","text":"Opening hours are now 9:00-18:00","evidence":[{"quote":"Hours: 9:00 AM - 6:00 PM","url":"https://example.com/store"}]}'
```

Evidence must be the exact words, from a file in this task's directory (`path`), a page this task opened (`url`), or the user's own words in this task. Never propose passwords, codes, identity or card numbers, or one-off details.
