# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub instead:
[Report a vulnerability](https://github.com/MarkusMeyer1/threepilot-mcp/security/advisories/new)
(the **Security** tab of this repository, then **Report a vulnerability**).

Include what you can of the following:

- the threepilot-mcp version (`npx threepilot-mcp --version` or `package.json`), your OS and Node.js version
- the tool and the arguments (or the command line) that show the problem
- what happens and what you expected

You will get an answer in the same private report. This is a small project maintained in spare time, so a fix may take a while; the report stays private until a fixed version is published.

## Supported versions

Only the latest version published on npm gets security fixes.

## What counts

threepilot runs on your own machine, next to your coding agent. Examples of problems worth reporting:

- the local web server serving a file outside the project folder, or accepting connections from anything other than `127.0.0.1`
- a page reaching the internet while `allowNetwork` is off
- `create`, `assets` or `export` writing outside the place it was asked to, or overwriting a file it says it keeps
- a downloaded asset or a converted file making threepilot run code on your machine

Working as designed, not a vulnerability:

- `eval` runs the JavaScript it is given in the open page, and `open` with `start` runs the dev server command it is given. Your agent chooses both, as it does with any other command it runs.
- A page you open can do anything a web page can do in a browser.
