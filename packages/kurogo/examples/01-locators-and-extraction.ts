/**
 * Launches headless Chromium over `--remote-debugging-pipe`, loads an
 * interactive HTML page, drives it with pipeable `Locator.*` operations against
 * the co-provided `Page | Frame` services, and extracts schema-validated data
 * with unified `Page.evaluate(Schema, fn)`.
 *
 * Run from the repository root:
 *   pnpm exec tsx --tsconfig tsconfig.tests.json packages/kurogo/examples/01-locators-and-extraction.ts
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Schema } from "effect"
import { Browser, Chromium, Locator, Page } from "kurogo"

const Task = Schema.Struct({
  title: Schema.String,
  priority: Schema.Literals(["low", "high"]),
  done: Schema.Boolean
})

const TaskBoard = Schema.Struct({
  heading: Schema.String,
  visibleCount: Schema.Int,
  tasks: Schema.Array(Task)
})

// Pure, unbound locators defined once at module scope and reused across pages and iframes.
const titleInput = Locator.label("Task title").pipe(Locator.describe("task title input"))
const prioritySelect = Locator.label("Priority").pipe(Locator.describe("task priority select"))
const addTaskButton = Locator.role("button", { name: "Add task" })
const taskList = Locator.testId("task-list")
const releaseNotesToggle = taskList.pipe(
  Locator.find(Locator.css("li")),
  Locator.filter({ hasText: "Write release notes" }),
  Locator.find(Locator.role("button", { name: "Toggle" })),
  Locator.describe("release notes toggle button")
)
const taskItems = taskList.pipe(Locator.find(Locator.css("li span")))

const html = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Task Triage</title></head>
  <body>
    <main>
      <h1>Task Triage</h1>
      <form id="new-task">
        <label for="title-input">Task title</label>
        <input id="title-input" type="text" placeholder="Describe the task" />

        <label for="priority-select">Priority</label>
        <select id="priority-select">
          <option value="low">Low</option>
          <option value="high">High</option>
        </select>

        <label>
          <input id="urgent-checkbox" type="checkbox" />
          Mark done immediately
        </label>

        <button type="submit">Add task</button>
      </form>

      <ul data-testid="task-list">
        <li data-priority="low" data-done="false">
          <span>Write release notes</span>
          <button type="button" class="toggle">Toggle</button>
        </li>
      </ul>
    </main>
    <script>
      const form = document.getElementById("new-task")
      const list = document.querySelector("[data-testid='task-list']")
      const bindToggle = (li) => {
        li.querySelector(".toggle").addEventListener("click", () => {
          li.dataset.done = li.dataset.done === "true" ? "false" : "true"
        })
      }
      list.querySelectorAll("li").forEach(bindToggle)

      form.addEventListener("submit", (event) => {
        event.preventDefault()
        const title = document.getElementById("title-input").value.trim()
        const priority = document.getElementById("priority-select").value
        const done = document.getElementById("urgent-checkbox").checked
        if (!title) return

        const li = document.createElement("li")
        li.dataset.priority = priority
        li.dataset.done = String(done)

        const span = document.createElement("span")
        span.textContent = title
        const btn = document.createElement("button")
        btn.type = "button"
        btn.className = "toggle"
        btn.textContent = "Toggle"

        li.append(span, " ", btn)
        bindToggle(li)
        list.appendChild(li)
        form.reset()
      })
    </script>
  </body>
</html>`

const program = Effect.gen(function*() {
  yield* Page.setContent(html)

  // Drive the form with pipeable `Locator.*` actions against the ambient `Frame` service.
  yield* titleInput.pipe(Locator.fill("Audit CDP transport cleanup"))
  yield* prioritySelect.pipe(Locator.selectOption("high"))
  yield* addTaskButton.pipe(Locator.click)
  yield* releaseNotesToggle.pipe(Locator.click)

  // Wait until the first item is visible, then read all item labels.
  yield* taskItems.pipe(Locator.first, Locator.waitFor("visible"))
  const labels = yield* taskItems.pipe(Locator.allInnerTexts)

  // Extract and validate structured DOM state through unified Schema-aware `Page.evaluate`.
  const board = yield* Page.evaluate(TaskBoard, () => ({
    heading: document.querySelector("h1")?.textContent ?? "",
    visibleCount: document.querySelectorAll("[data-testid='task-list'] li").length,
    tasks: Array.from(document.querySelectorAll("[data-testid='task-list'] li"), (li) => ({
      title: li.querySelector("span")?.textContent ?? "",
      priority: li.getAttribute("data-priority"),
      done: li.getAttribute("data-done") === "true"
    }))
  }))

  const pagePng = yield* Page.screenshot({ format: "png" })
  const listPng = yield* taskList.pipe(Locator.screenshot({ format: "png" }))

  yield* Console.log(`Page title: ${yield* Page.title}`)
  yield* Console.log(`Labels: ${JSON.stringify(labels)}`)
  yield* Console.log(`Board: ${JSON.stringify(board, null, 2)}`)
  yield* Console.log(`Page screenshot: ${pagePng.byteLength} bytes, list screenshot: ${listPng.byteLength} bytes`)
}).pipe(
  // Opens an isolated incognito context + blank tab, co-provides `Page | Frame`, and closes both on exit.
  Page.withIsolated({ viewport: { width: 1280, height: 800 } }),
  Browser.withDefaultTimeout("10 seconds"),
  Effect.provide(Chromium.layerLaunch()),
  Effect.provide(NodeServices.layer)
)

NodeRuntime.runMain(program)
