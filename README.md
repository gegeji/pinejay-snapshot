<p align="center">
  <img src="assets/pinejay-logo.png" alt="Pinejay" width="180">
</p>

# Pinejay

Pinejay is a personal AI assistant you run on your own server and talk to mostly in Telegram. Built on [NanoClaw](https://github.com/qwibitai/nanoclaw) and powered by the Claude and Codex SDKs, it organizes your life into a Telegram forum group where each topic has its own focused assistant. Each assistant runs inside its own isolated container, and real credentials stay in the Host process.

Want to see what it feels like in practice? Try the [Pinejay showcase](https://gegeji.github.io/pinejay-showcase/), an interactive tour built with fictional data.

## What it does

Each topic in your Telegram group handles one part of daily life:

| Topic | What it does for you |
| --- | --- |
| **Personal assistant** | Your main chat assistant. It draws on your diary, mail, digests, and long-term memory, so you can ask questions or get things done without repeating context. |
| **Diary (Chronicle)** | Keep a diary simply by chatting like you would with a friend. It quietly remembers the people, places, and events in your life and brings up the right background whenever they come up again. |
| **Courses** | Learn any subject through back-and-forth lessons in chat, with on-demand re-explanations, quick practice cards, and daily vocabulary. |
| **Feed digest** | Follows your news and RSS sources and sends a curated daily digest that adapts to your replies. |
| **Email** | Interrupts you right away for urgent mail and summarizes everything else on a schedule. |
| **Cross-session review** | Reviews recent conversations across all topics each day to catch dropped tasks, recurring problems, and drift in direction. |
| **Weather** | Sends a morning forecast focused on what is worth watching, and alerts you with a map whenever official weather warnings change for your watched places. |
| **Widgets** | Turns answers into interactive charts, timelines, maps, and visual explanations right inside a reply, double-checked by a second model before sending. |

Every assistant can also read and write files, run code, browse the web, generate images, reply with voice, and schedule reminders or recurring tasks.

## How to run it

Point your own coding agent, such as Claude Code or Codex, at this repository. It can read the setup scripts and configuration example, work out how to configure and run Pinejay on your machine, and set it up for you.

## About this repository

This repository publishes periodic release snapshots of Pinejay without development history. The handbook in `docs/design` includes introduction chapters 01–07, written in Chinese.

It is shared as a reference implementation and does not accept pull requests. Please send general improvements upstream to [NanoClaw](https://github.com/qwibitai/nanoclaw).

## Credits and license

Pinejay is built on [NanoClaw](https://github.com/qwibitai/nanoclaw). Thanks to the NanoClaw authors and contributors.

Pinejay is released under the [MIT License](LICENSE). The license file keeps NanoClaw's copyright notice and adds the Pinejay copyright line.
