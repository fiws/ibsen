export type SandboxAppId = "shop" | "tasks"

export interface SandboxAppDefinition {
  readonly id: SandboxAppId
  readonly url: string
  readonly title: string
  readonly html: string
}

const SHARED_STYLES = `
  :root {
    --bg: #ffffff;
    --surface: #f9fafb;
    --muted: #f3f4f6;
    --border: #e4e4e7;
    --border-strong: #d4d4d8;
    --text: #111114;
    --text-2: #52525b;
    --text-3: #71717a;
    --accent: #3b5bdb;
    --accent-soft: #eef2ff;
    --green: #15803d;
    --green-soft: #ecfdf5;
    --green-border: #86efac;
    --red: #dc2626;
    --amber: #b45309;
    --amber-soft: #fffbeb;
    --amber-border: #fcd34d;
  }

  html[data-theme="dark"] {
    --bg: #0c0c0f;
    --surface: #14141a;
    --muted: #1c1c24;
    --border: #272733;
    --border-strong: #373746;
    --text: #f4f4f6;
    --text-2: #b4b4c2;
    --text-3: #828292;
    --accent: #818cf8;
    --accent-soft: #1e2040;
    --green: #4ade80;
    --green-soft: #0f291c;
    --green-border: #166534;
    --red: #f87171;
    --amber: #fbbf24;
    --amber-soft: #2a200d;
    --amber-border: #92400e;
  }

  * { box-sizing: border-box; }

  body {
    margin: 0;
    padding: 14px;
    font-family: sans-serif;
    font-size: 13px;
    line-height: 1.45;
    background: var(--bg);
    color: var(--text);
  }

  button, input {
    font: inherit;
    color: inherit;
  }

  .app-shell {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .app-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--border);
  }

  .app-title {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
  }

  .app-subtitle {
    margin: 0;
    font-size: 11px;
    color: var(--text-3);
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-size: 11px;
    color: var(--text-2);
  }

  .badge strong {
    color: var(--accent);
  }

  .row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .input {
    width: 100%;
    height: 30px;
    padding: 0 9px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text);
    font-size: 12px;
  }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }

  .btn-primary {
    border-color: var(--accent);
    background: var(--accent);
    color: #ffffff;
  }

  html[data-theme="dark"] .btn-primary {
    color: #0c0c0f;
  }

  .btn-danger {
    color: var(--red);
  }

  .btn:disabled {
    opacity: 0.5;
  }

  .status-banner {
    padding: 7px 10px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-size: 12px;
    color: var(--text-2);
    min-height: 32px;
  }

  .status-banner.is-success {
    border-color: var(--green-border);
    background: var(--green-soft);
    color: var(--green);
    font-weight: 600;
  }

  .status-banner.is-warn {
    border-color: var(--amber-border);
    background: var(--amber-soft);
    color: var(--amber);
    font-weight: 600;
  }
`

const SHOP_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Kurogo Store</title>
    <style>
      ${SHARED_STYLES}
      .product-list {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .product-card {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 10px;
        border: 1px solid var(--border);
        border-radius: 7px;
        background: var(--surface);
      }
      .product-card[hidden] {
        display: none;
      }
      .product-name {
        font-weight: 700;
        font-size: 12.5px;
        color: var(--text);
      }
      .product-meta {
        font-size: 11px;
        color: var(--text-3);
      }
      .banner-strip {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 6px;
        border: 1px dashed var(--border-strong);
        background: var(--surface);
        font-size: 11px;
        color: var(--text-2);
      }
      .checkout-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding-top: 8px;
        border-top: 1px solid var(--border);
      }
      .feed-tag {
        display: inline-block;
        font-family: monospace;
        font-size: 11px;
        padding: 1px 6px;
        margin-left: 4px;
        border-radius: 4px;
        background: var(--accent-soft);
        color: var(--accent);
      }
      .promo-badge {
        display: inline-flex;
        align-items: center;
        padding: 2px 7px;
        border-radius: 999px;
        border: 1px solid var(--green-border);
        background: var(--green-soft);
        color: var(--green);
        font-size: 11px;
        font-weight: 700;
      }
      .promo-badge[hidden] {
        display: none;
      }
    </style>
  </head>
  <body>
    <div class="app-shell">
      <header class="app-header">
        <div class="row">
          <h1 class="app-title">Kurogo Store</h1>
          <span class="promo-badge" id="promo-badge" data-testid="promo-badge" hidden></span>
        </div>
        <div class="row">
          <button type="button" class="btn" id="sync-btn">Sync catalog</button>
          <span class="badge">Cart <strong data-testid="cart-count">0</strong></span>
        </div>
      </header>

      <div class="row">
        <input
          type="search"
          role="searchbox"
          aria-label="Search products"
          placeholder="Search products..."
          class="input"
          id="search-input"
        />
      </div>

      <div class="banner-strip" data-testid="catalog-feed">
        <span id="feed-label">Catalog: local seed (3 items)</span>
        <span id="banner-status" class="app-subtitle">banner.png: idle</span>
      </div>

      <div class="product-list" id="product-list">
        <article class="product-card" data-testid="product-card" data-name="Effect Core Handbook">
          <div>
            <div class="product-name">Effect Core Handbook</div>
            <div class="product-meta">Structured concurrency &amp; layers · $28</div>
          </div>
          <button type="button" class="btn">Add to cart</button>
        </article>
        <article class="product-card" data-testid="product-card" data-name="Kurogo Field Guide">
          <div>
            <div class="product-name">Kurogo Field Guide</div>
            <div class="product-meta">CDP &amp; WebDriver BiDi patterns · $20</div>
          </div>
          <button type="button" class="btn">Add to cart</button>
        </article>
        <article class="product-card" data-testid="product-card" data-name="Typed Streams Mug">
          <div>
            <div class="product-name">Typed Streams Mug</div>
            <div class="product-meta">Ceramic 12oz matte black · $16</div>
          </div>
          <button type="button" class="btn">Add to cart</button>
        </article>
      </div>

      <div class="checkout-bar">
        <div class="status-banner" role="status" data-testid="order-status" style="flex: 1;">
          Ready to order
        </div>
        <button type="button" class="btn btn-primary" id="place-order-btn">Place order</button>
      </div>
    </div>

    <script>
      (function() {
        var cartCount = 0;
        var cartCountEl = document.querySelector('[data-testid="cart-count"]');
        var searchInput = document.getElementById("search-input");
        var productList = document.getElementById("product-list");
        var orderStatus = document.querySelector('[role="status"]');
        var placeOrderBtn = document.getElementById("place-order-btn");
        var syncBtn = document.getElementById("sync-btn");
        var feedLabel = document.getElementById("feed-label");
        var bannerStatus = document.getElementById("banner-status");
        var promoBadge = document.getElementById("promo-badge");

        var promoMatch = document.cookie.match(/(?:^|;\\s*)promo=([^;]+)/);
        if (promoMatch && promoBadge) {
          var promoText = promoMatch[1];
          try {
            promoText = decodeURIComponent(promoText);
          } catch (e) {}
          promoBadge.textContent = promoText;
          promoBadge.removeAttribute("hidden");
        }

        var cards = productList.querySelectorAll('[data-testid="product-card"]');
        for (var i = 0; i < cards.length; i++) {
          (function(card) {
            var btn = card.querySelector("button");
            btn.addEventListener("click", function() {
              cartCount += 1;
              cartCountEl.textContent = String(cartCount);
              orderStatus.className = "status-banner";
              orderStatus.textContent = "Added " + (card.getAttribute("data-name") || "item") + " (" + cartCount + " in cart)";
            });
          })(cards[i]);
        }

        function applySearch() {
          var q = (searchInput.value || "").trim().toLowerCase();
          for (var j = 0; j < cards.length; j++) {
            var name = (cards[j].getAttribute("data-name") || "").toLowerCase();
            if (q !== "" && name.indexOf(q) === -1) {
              cards[j].setAttribute("hidden", "");
            } else {
              cards[j].removeAttribute("hidden");
            }
          }
        }
        searchInput.addEventListener("input", applySearch);
        searchInput.addEventListener("change", applySearch);

        syncBtn.addEventListener("click", function() {
          syncBtn.disabled = true;
          feedLabel.textContent = "Loading /api/items...";
          Promise.all([
            fetch("/api/items")
              .then(function(res) { return res.json(); })
              .then(function(data) {
                var items = Array.isArray(data && data.items) ? data.items : [];
                feedLabel.innerHTML = 'Synced: <span data-testid="synced-items">' +
                  items.map(function(item) { return '<span class="feed-tag">' + String(item) + '</span>'; }).join("") +
                  '</span>';
              })
              .catch(function() {
                feedLabel.textContent = "Catalog request failed";
              }),
            fetch("/assets/banner.png")
              .then(function() {
                bannerStatus.textContent = "banner.png: loaded";
              })
              .catch(function() {
                bannerStatus.textContent = "banner.png: blocked";
              })
          ]).then(function() {
            syncBtn.disabled = false;
          });
        });

        placeOrderBtn.addEventListener("click", function() {
          var qty = Math.max(1, cartCount);
          placeOrderBtn.disabled = true;
          placeOrderBtn.textContent = "Placing order...";
          orderStatus.className = "status-banner is-warn";
          orderStatus.textContent = "Submitting order...";

          fetch("/api/orders?quantity=" + qty, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ quantity: qty })
          })
            .then(function(res) { return res.json(); })
            .then(function(data) {
              var id = data && data.orderId ? data.orderId : "ord_live_01";
              orderStatus.className = "status-banner is-success";
              orderStatus.textContent = "Order " + id + " confirmed";
            })
            .catch(function(err) {
              orderStatus.className = "status-banner is-warn";
              orderStatus.textContent = "Order failed: " + (err && err.message ? err.message : "network error");
            })
            .then(function() {
              placeOrderBtn.disabled = false;
              placeOrderBtn.textContent = "Place order";
            });
        });
      })();
    </script>
  </body>
</html>
`

const TASKS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Kurogo Tasks</title>
    <style>
      ${SHARED_STYLES}
      .task-list {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .task-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 10px;
        border: 1px solid var(--border);
        border-radius: 7px;
        background: var(--surface);
      }
      .task-item[hidden] {
        display: none;
      }
      .task-label {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: 1;
      }
      .task-item.is-done .task-text {
        text-decoration: line-through;
        color: var(--text-3);
      }
      .task-text {
        font-size: 12.5px;
        font-weight: 600;
      }
      .filter-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .filter-tabs {
        display: inline-flex;
        gap: 4px;
      }
      .filter-tab {
        height: 25px;
        padding: 0 8px;
        border: 1px solid var(--border);
        border-radius: 5px;
        background: transparent;
        font-size: 11px;
        color: var(--text-2);
      }
      .filter-tab[aria-pressed="true"] {
        background: var(--accent-soft);
        border-color: var(--accent);
        color: var(--accent);
        font-weight: 600;
      }
    </style>
  </head>
  <body>
    <div class="app-shell">
      <header class="app-header">
        <h1 class="app-title">Kurogo Tasks</h1>
        <span class="badge"><strong data-testid="remaining-count">2</strong> open</span>
      </header>

      <form class="row" id="task-form">
        <input id="new-task-input" type="text" class="input" placeholder="Add a task..." aria-label="New task" />
        <button type="submit" class="btn btn-primary">Add task</button>
      </form>

      <div class="filter-bar">
        <div class="filter-tabs" role="group" aria-label="Filter tasks">
          <button type="button" class="filter-tab" data-filter="all" aria-pressed="true">All</button>
          <button type="button" class="filter-tab" data-filter="active" aria-pressed="false">Active</button>
          <button type="button" class="filter-tab" data-filter="done" aria-pressed="false">Done</button>
        </div>
        <span class="app-subtitle" role="status" data-testid="task-status">3 tasks listed</span>
      </div>

      <ul class="task-list" id="task-list">
        <li class="task-item" data-done="false">
          <label class="task-label">
            <input type="checkbox" />
            <span class="task-text">Write locator tests</span>
          </label>
          <button type="button" class="btn btn-danger">Delete</button>
        </li>
        <li class="task-item" data-done="false">
          <label class="task-label">
            <input type="checkbox" />
            <span class="task-text">Mock /api/orders route</span>
          </label>
          <button type="button" class="btn btn-danger">Delete</button>
        </li>
        <li class="task-item is-done" data-done="true">
          <label class="task-label">
            <input type="checkbox" checked />
            <span class="task-text">Deploy docs site</span>
          </label>
          <button type="button" class="btn btn-danger">Delete</button>
        </li>
      </ul>
    </div>

    <script>
      (function() {
        var activeFilter = "all";
        var form = document.getElementById("task-form");
        var input = document.getElementById("new-task-input");
        var list = document.getElementById("task-list");
        var remainingEl = document.querySelector('[data-testid="remaining-count"]');
        var statusEl = document.querySelector('[data-testid="task-status"]');
        var filterButtons = document.querySelectorAll(".filter-tab");

        function syncCounts() {
          var items = list.querySelectorAll(".task-item");
          var open = 0;
          var visible = 0;
          for (var i = 0; i < items.length; i++) {
            var item = items[i];
            var done = item.getAttribute("data-done") === "true";
            if (!done) open += 1;
            var hide = (activeFilter === "active" && done) || (activeFilter === "done" && !done);
            if (hide) {
              item.setAttribute("hidden", "");
            } else {
              item.removeAttribute("hidden");
              visible += 1;
            }
          }
          remainingEl.textContent = String(open);
          statusEl.textContent = visible + " task" + (visible === 1 ? "" : "s") + " listed";
        }

        function bindItem(item) {
          var checkbox = item.querySelector('input[type="checkbox"]');
          var delBtn = item.querySelector("button");
          checkbox.addEventListener("change", function() {
            var done = checkbox.checked;
            item.setAttribute("data-done", String(done));
            if (done) item.classList.add("is-done");
            else item.classList.remove("is-done");
            syncCounts();
          });
          delBtn.addEventListener("click", function() {
            var textEl = item.querySelector(".task-text");
            var title = textEl ? textEl.textContent : "task";
            item.remove();
            syncCounts();
            statusEl.textContent = "Deleted: " + title;
          });
        }

        var initialItems = list.querySelectorAll(".task-item");
        for (var k = 0; k < initialItems.length; k++) {
          bindItem(initialItems[k]);
        }

        form.addEventListener("submit", function(ev) {
          ev.preventDefault();
          var text = (input.value || "").trim();
          if (!text) return;
          var li = document.createElement("li");
          li.className = "task-item";
          li.setAttribute("data-done", "false");
          li.innerHTML =
            '<label class="task-label"><input type="checkbox" /><span class="task-text"></span></label>' +
            '<button type="button" class="btn btn-danger">Delete</button>';
          li.querySelector(".task-text").textContent = text;
          bindItem(li);
          list.appendChild(li);
          input.value = "";
          syncCounts();
        });

        for (var f = 0; f < filterButtons.length; f++) {
          (function(btn) {
            btn.addEventListener("click", function() {
              activeFilter = btn.getAttribute("data-filter") || "all";
              for (var j = 0; j < filterButtons.length; j++) {
                filterButtons[j].setAttribute("aria-pressed", String(filterButtons[j] === btn));
              }
              syncCounts();
            });
          })(filterButtons[f]);
        }

        syncCounts();
      })();
    </script>
  </body>
</html>
`

export const SANDBOX_APPS: Readonly<Record<SandboxAppId, SandboxAppDefinition>> = {
  shop: {
    id: "shop",
    url: "https://demo.kurogo.dev/shop",
    title: "Kurogo Store",
    html: SHOP_HTML
  },
  tasks: {
    id: "tasks",
    url: "https://demo.kurogo.dev/tasks",
    title: "Kurogo Tasks",
    html: TASKS_HTML
  }
}
