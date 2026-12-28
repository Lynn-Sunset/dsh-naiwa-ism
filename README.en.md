# Naiwa-ism · 奶蛙主义

[简体中文](./README.md) · English

Naiwa-ism brings a [desktop pet](#desktop-pet) and [storytelling tools](#usage) to DeepSeek Harness. Click the pet to chat, share images, or check project progress. Use the tools to write stories in Naiwa’s playful voice, create art prompts, or shape the rhythm of dialogue. The Web panel lets you choose a persona, switch the interface language, and control the theme and end-of-turn sounds.

<img src="./assets/naiwa.png" alt="Three poses of Naiwa, from holding its belly to throwing its head back in laughter" width="720">

The preview comes from tzshuai07’s Naiwa desktop pet and is distributed under the upstream MIT license. [Original image](https://github.com/tzshuai07/naiwa/blob/main/docs/preview.png) · [Included license](./assets/naiwa-LICENSE.txt)

## Compatibility

Supported DeepSeek Harness versions are `0.2.2-rc.5` on the default channel and `0.2.3-alpha.2` on the preview channel. Running the alpha via npm or from source requires Node.js `^24.22.3 || >=26.13.1`. The desktop app includes its own runtime.

## Installation

1. In the Harness window where you want to use Naiwa, open **Plugins → Add plugin** in the sidebar. DSH NEXT and a separately launched Harness Web instance each have their own plugin list. To use Naiwa on desktop, install it in DSH NEXT.
2. Paste `https://github.com/Lynn-Sunset/dsh-naiwa-ism.git` and install it. If you already downloaded and extracted the repository, you can enter the absolute path to its `plugin` directory, such as `D:/Projects/dsh-naiwa-ism/plugin` on Windows.
3. Select **Enable now** if prompted. If a restart is required on Windows, right-click the DSH icon in the system tray, quit the app, then reopen DSH NEXT. For a standalone Web instance, restart the Harness service and refresh the page.
4. Under **Plugins → Installed plugins**, confirm that `@local/dsh-naiwa-ism` is enabled. Open a new session and enter `/naiwa status`. Once Naiwa reports its settings, choose **Naiwa → Pet → Cycling** beside the message input to see the pet.

You can also ask the plugin manager in a chat in that same window to install from a local directory. Replace the example path in these `install_bundle` arguments with your extracted directory.

```json
{"action": "install_bundle", "target": "D:/Projects/dsh-naiwa-ism/plugin"}
```

**The Windows shortcut opens no visible window?** If DSH is set to keep running in the background, closing the window leaves it in the system tray. Click the DSH tray icon to bring the window back. You may need to expand the hidden icons first.

**Naiwa missing from the desktop app’s installed list?** Open **Add plugin** in DSH NEXT and submit the install source again. If it fails, include your DSH NEXT version and the first error shown by the plugin manager when reporting the problem.

## Desktop pet

Open **Naiwa → Pet** beside the message input and choose **Cycling**, **Ballet**, **Hopping**, or **Laughing**. In Cycling mode, Naiwa rides across the Harness page. Drag the pet to park it where you like, then click it to hear it laugh and open its own chat.

<img src="./plugin/docs/pet-chat-en.png" width="464" alt="Naiwa on a bicycle below its chat window, with Check progress, Add image, and Send buttons">

- **Chat about text or images.** Paste a screenshot and ask, “What does the button in the bottom right do?” The reply appears as it arrives. Each session keeps its chat history locally, so you can pick up after a refresh or restart. Follow-ups use the latest image, or you can select **Use this image** on an earlier one.
- **Find out where a task got stuck.** Choose **Check progress** to see recent commands alongside their results and the last error from a failed step. Expand a step to read the original command and output. The chat also shows when Naiwa is reading the session log or looking something up on the web.
- **Ask “What is the main agent thinking?”** Naiwa uses saved reasoning from the latest turn alongside tool results to distinguish plans from completed work. A note below the reply shows how many excerpts it used.
- **Check the end of a progress reply for updates.** Naiwa checks the main session once more when it finishes answering. If a running test finished during the reply, for example, a short note shows the result and the step updates. This check makes no extra model request and stays quiet if nothing changed. Choose **Check progress** again to refresh later.
- **Steer the task while talking to Naiwa.** After checking progress, type “Tell the main chat to reproduce the desktop issue before editing the code” in the same box. Say “Send your last suggestion to the main chat” or choose **Ask Naiwa to relay** under a particular reply. Naiwa shows the text the main chat received. When the main chat is only generating a reply and Naiwa verifies the instruction in the DSH archive, it can interrupt that generation and resume the same chat with your correction. The unfinished reply may be cut short. If a tool or goal is active, other input is queued, or the checkpoint cannot be verified, Naiwa leaves the instruction for the next step. The receipt explains the decision. An idle session starts a new turn.
- **Relay a question.** Type “Tell the main chat: Did the tests pass?” to send the question exactly as written. Questions about how steering works stay in pet chat.
- **Continue a reply.** If Naiwa reaches the length limit, select **Continue reply** below the unfinished message. This also works after a refresh.
- **Move the chat out of your way.** On desktop, drag anywhere in the dialog. On a touchscreen, swipe to scroll or press and hold to drag. Messages and code blocks have separate copy buttons.

<details>
<summary>Watch Naiwa hop off the bicycle, celebrate, and ride on</summary>

<img src="./plugin/docs/pet-celebration-demo.webp" width="206" alt="Naiwa switches from cycling to a crouch, pushes off, tucks its knees, lands, and resumes cycling">

The six-pose jump plays when a reply finishes in the main chat or the pet’s own chat, including after a progress update. Naiwa skips the animation when your system requests reduced motion.

</details>

Pet chat and progress updates use the current session’s DeepSeek model and require a connection to the model service. Pet animations, background illustrations, and end-of-turn sounds work offline.

## Usage

To switch the panel and pet chat to English, open **奶蛙 → 界面语言 → English**. The browser remembers your choice. You can specify your preferred reply language in the conversation.

| Command or tool | What it does |
| --- | --- |
| `/naiwa strength naiwa` | Enable the Naiwa persona. |
| `/naiwa strength nailoong` | Switch to Nailoong, a curious, food-loving character. |
| `/naiwa strength off` | Turn off the persona and keep the tools available. |
| `/naiwa language zh` | Set the persona’s reply language to Chinese. Use `en` for English or `auto` to follow the user’s language. |
| `naiwa_gloss` | Give the model a five-beat writing guide and examples of Naiwa’s voice. |
| `naiwa_art` | Generate a color palette, art direction, and image prompts in Chinese and English. |
| `naiwa_speak` | Plan the rhythm of each sentence, provide examples, and flag code and URLs to preserve. |

For the full command and configuration reference, see the [plugin manual (Chinese)](./plugin/README.md).

## Tests

From the repository root, run `node --test tests/*.test.mjs` with Node.js 24. The plugin has no runtime npm dependencies.

## License

You may use, modify and distribute the original plugin code for noncommercial purposes. Commercial use requires separate prior written permission. Third-party materials follow their respective terms. [Full license](./LICENSE)
