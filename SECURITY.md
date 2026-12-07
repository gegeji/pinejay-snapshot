# Security Policy

## Supported Versions

Pinejay is a personal project with no release schedule or guaranteed support. Security reports are assessed against the current `main` branch. If a fix is made, it will normally land on `main`; older commits and other branches do not receive guaranteed backports.

## Reporting a Vulnerability

Use **Report a vulnerability** in this repository’s **Security** tab to send a private report to the maintainers. Please do not disclose vulnerability details in public issues or pull requests before the report has been assessed.

Include:

- The affected commit SHA and relevant configuration.
- A description of the issue and its security impact.
- Reproduction steps or a minimal proof of concept.
- Relevant logs or screenshots, with credentials, tokens, and personal data removed.

Test only systems you own or have permission to test. Do not include live credentials or other people's data in the report.

## Handling Reports

Reports are handled on a best-effort basis. There is no guaranteed response time, fix deadline, or security support commitment. Assessment, requests for more information, and any fix or mitigation will be discussed through the email thread. Please coordinate public disclosure with the maintainer.

## Upstream Issues

Pinejay is built on [NanoClaw](https://github.com/qwibitai/nanoclaw). If an issue also affects unmodified NanoClaw or another dependency, follow that project's security reporting process as well. Send Pinejay-specific reports to the address above.
