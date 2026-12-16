import { PreviewMode } from "typst-dom/typst-doc.mjs";
import type { ViewPoint } from "typst-dom/typst-doc.mjs";
import {
  TypstPreviewDocument as TypstDocument,
  TypstDomHookedElement,
  TypstDomWindowElement,
} from "typst-dom/index.preview.mjs";
import {
  rendererBuildInfo,
  createTypstRenderer,
} from "@myriaddreamin/typst.ts/dist/esm/renderer.mjs";
import renderModule from "@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm?url";
// @ts-ignore
// import { RenderSession as RenderSession2 } from "@myriaddreamin/typst-ts-renderer/pkg/wasm-pack-shim.mjs";
import { RenderSession } from "@myriaddreamin/typst.ts/dist/esm/renderer.mjs";
import { WebSocketSubject, webSocket } from "rxjs/webSocket";
import { Subject, Subscription, buffer, debounceTime, fromEvent, tap } from "rxjs";
import { handleHtmlPreviewFrame } from "./html-preview";
import { installLinkHistory } from "./nav";
import { Toc, installToc } from "./toc";
import { Notices, installNotices } from "./notices";
import {
  hub,
  hubConnect,
  hubFitCommonPage,
  hubWindowOff,
  hubWindowPages,
  hubNavigate,
  hubProbeFailed,
  hubRewindow,
  hubShowLastView,
  hubStatus,
  hubViewRestored,
  installHubPage,
} from "./hub";
export { PreviewMode } from "typst-dom/typst-doc.mjs";

// for debug propose
// queryObjects((window as any).TypstRenderSession);
(window as any).TypstRenderSession = RenderSession;
// (window as any).TypstRenderSessionKernel = RenderSession2;

const enc = new TextEncoder();
const dec = new TextDecoder();
const NOT_AVAILABLE = "current not available";
const COMMA = enc.encode(",");
export interface WsArgs {
  url: string;
  previewMode: PreviewMode;
  isContentPreview: boolean;
}

export async function wsMain({ url, previewMode, isContentPreview }: WsArgs) {
  if (!url) {
    const hookedElem = document.getElementById("typst-app");
    if (hookedElem) {
      hookedElem.innerHTML = "";
    }
    return () => {};
  }
  const windowElem = document.getElementById("typst-container")! as TypstDomWindowElement;
  // under the hub, the pages shown last, painted before the renderer loads
  await hubShowLastView();

  let disposed = false;
  let $ws: WebSocketSubject<ArrayBuffer> | undefined = undefined;
  const subsribes: Subscription[] = [];
  let toc: Toc | undefined = undefined;
  let notices: Notices | undefined = undefined;
  // What names this document in the page's storage. Under the hub every
  // document shares one origin, and two can have the same file name.
  const docKey = hub ? hub.path : document.title;

  function createSvgDocument(kModule: RenderSession) {
    const hookedElem = document.getElementById("typst-app")! as TypstDomHookedElement;
    if (hookedElem.firstElementChild?.tagName !== "svg") {
      hookedElem.innerHTML = "";
    }
    const resizeTarget = document.getElementById("typst-container-main")!;

    const svgDoc = new TypstDocument({
      windowElem,
      hookedElem,
      kModule,
      previewMode,
      isContentPreview,
      // set rescale target to `body`
      retrieveDOMState() {
        return {
          width: resizeTarget.clientWidth,
          height: resizeTarget.offsetHeight,
          boundingRect: resizeTarget.getBoundingClientRect(),
        };
      },
    });

    // drag (panal resizing) -> rescaling
    // window.onresize = () => svgDoc.rescale();
    subsribes.push(fromEvent(window, "resize").subscribe(() => svgDoc.addViewportChange()));

    // Only a partial render depends on the view. A full one rendered the whole
    // document again half a second after every scroll, and froze the page for
    // as long (a third of a second in a long one) to change nothing.
    if (!isContentPreview) {
      subsribes.push(
        fromEvent(resizeTarget, "scroll")
          .pipe(debounceTime(500))
          .subscribe(() => svgDoc.impl.partialRendering && svgDoc.addViewportChange()),
      );
    }

    if (previewMode === PreviewMode.Doc && !isContentPreview) {
      const panel = installToc(windowElem, {
        jump(page, x, y) {
          // as a link in the document does, so Cmd+[ comes back (nav.ts)
          const rootElem = document.getElementById("typst-app")?.firstElementChild;
          if (rootElem) {
            (window as any).handleTypstLocation(rootElem, page, x, y);
          }
        },
        refit: () => {
          svgDoc.impl.refit();
          hubRewindow();
        },
        storageKey: `typst-preview-toc ${docKey}`,
      });
      toc = panel;
      subsribes.push(new Subscription(() => panel.dispose()));
    }

    // The view as it changes, and as the page goes (restoreView). A zoom
    // scrolls too: it keeps a point in place.
    subsribes.push(
      fromEvent(resizeTarget, "scroll")
        .pipe(debounceTime(300))
        .subscribe(() => saveView(svgDoc)),
      fromEvent(window, "pagehide").subscribe(() => saveView(svgDoc)),
      fromEvent(document, "visibilitychange").subscribe(() => {
        if (document.visibilityState === "hidden") {
          saveView(svgDoc);
        }
      }),
    );

    // Handle messages sent from the extension to the webview
    subsribes.push(
      fromEvent<MessageEvent>(window, "message").subscribe((event) => {
        const message = event.data; // The json data that the extension sent
        switch (message.type) {
          case "outline": {
            svgDoc.setOutineData(message.outline);
            break;
          }
        }
      }),
    );

    const focusInput = () => {
      const inpPageSelector = document.getElementById("typst-page-selector") as
        | HTMLSelectElement
        | undefined;
      if (inpPageSelector) {
        inpPageSelector.focus();
      }
    };

    const blurInput = () => {
      const inpPageSelector = document.getElementById("typst-page-selector") as
        | HTMLSelectElement
        | undefined;
      if (inpPageSelector) {
        inpPageSelector.blur();
      }
    };

    const updateDiff = (diff: number) => () => {
      const pageSelector = document.getElementById("typst-page-selector") as
        | HTMLSelectElement
        | undefined;

      if (pageSelector) {
        console.log("updateDiff", diff);
        const v = pageSelector.value;
        if (v.length === 0) {
          return;
        }
        const page = Number.parseInt(v) + diff;
        if (page <= 0) {
          return;
        }
        if (svgDoc.setPartialPageNumber(page)) {
          pageSelector.value = page.toString();
          blurInput();
        }
      }
    };

    const updatePrev = updateDiff(-1);
    const updateNext = updateDiff(1);

    const pagePrevSelector = document.getElementById("typst-page-prev-selector");
    if (pagePrevSelector) {
      pagePrevSelector.addEventListener("click", updatePrev);
    }
    const pageNextSelector = document.getElementById("typst-page-next-selector");
    if (pageNextSelector) {
      pageNextSelector.addEventListener("click", updateNext);
    }

    if (previewMode === PreviewMode.Slide) {
      {
        const inpPageSelector = document.getElementById("typst-page-selector") as
          | HTMLSelectElement
          | undefined;
        if (inpPageSelector) {
          inpPageSelector.addEventListener("input", () => {
            if (inpPageSelector.value.length === 0) {
              return;
            }
            const page = Number.parseInt(inpPageSelector.value);
            svgDoc.setPartialPageNumber(page);
          });
        }
      }
    }

    const toggleHelp = () => {
      const help = document.getElementById("typst-help-panel");
      console.log("toggleHelp", help);
      if (help) {
        help.classList.toggle("hidden");
      }
    };

    const removeHelp = () => {
      const help = document.getElementById("typst-help-panel");
      if (help) {
        help.classList.add("hidden");
      }
    };

    const toggleTheme = () => {
      const typstApp = document.getElementById("typst-app");
      console.log("toggleTheme", typstApp);
      if (typstApp) {
        typstApp.classList.toggle("invert-colors");
      }
    };

    const helpButton = document.getElementById("typst-top-help-button");
    helpButton?.addEventListener("click", toggleHelp);

    const isMac = navigator.platform.toUpperCase().indexOf("MAC") !== -1;
    window.addEventListener("keydown", (e) => {
      // Typing in the contents panel's filter is not for us.
      if ((e.target as Element)?.id === "typst-toc-filter") {
        return;
      }
      // The start and the end of the document — Cmd+Up / Cmd+Down on a Mac,
      // Home / End, Ctrl+Home / Ctrl+End — at once: the browser's smooth
      // scroll paints a page at every frame of the way.
      const command = (isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey;
      const plain = !(e.metaKey || e.ctrlKey || e.altKey || e.shiftKey);
      const edge =
        (isMac && command && (e.key === "ArrowUp" || e.key === "ArrowDown")) ||
        ((plain || command) && (e.key === "Home" || e.key === "End"));
      if (previewMode === PreviewMode.Doc && edge) {
        e.preventDefault();
        const start = e.key === "ArrowUp" || e.key === "Home";
        resizeTarget.scrollTo({ top: start ? 0 : resizeTarget.scrollHeight, behavior: "instant" });
        return;
      }
      // Other browser and OS shortcuts (Cmd+T, Ctrl+L, ...) are not ours.
      if (e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }

      let handled = true;

      const scrollDelta = 50;

      switch (e.key) {
        case "ArrowLeft":
        case "ArrowUp":
          if (previewMode === PreviewMode.Slide) {
            blurInput();
            removeHelp();
            updatePrev();
          } else {
            handled = false;
          }
          break;
        case " ":
        case "ArrowRight":
        case "ArrowDown":
          if (previewMode === PreviewMode.Slide) {
            blurInput();
            removeHelp();
            updateNext();
          } else {
            handled = false;
          }
          break;
        case "j":
          resizeTarget.scrollBy({ top: + scrollDelta, behavior: "instant" });
          break;
        case "k":
          resizeTarget.scrollBy({ top: - scrollDelta, behavior: "instant" });
          break;
        case "h":
          resizeTarget.scrollBy({ top: - scrollDelta * 10, behavior: "smooth" });
          break;
        case "l":
          resizeTarget.scrollBy({ top: + scrollDelta * 10, behavior: "smooth" });
          break;
        case "?":
          blurInput();
          toggleHelp();
          break;
        case "g":
          removeHelp();
          focusInput();
          break;
        case "Escape":
          removeHelp();
          blurInput();
          handled = false;
          break;
        case "t":
          toggleTheme();
          break;
        case "o":
          if (toc) {
            removeHelp();
            toc.toggle();
          } else {
            handled = false;
          }
          break;
        default:
          handled = false;
      }

      if (handled) {
        e.preventDefault();
      }
    });

    // Before the link history: a click on a notice stops there (notices.ts).
    notices = installNotices((message) => {
      if (socketOpen) {
        windowElem.typstWebsocket.send(message);
      }
    });
    subsribes.push(
      notices.subscription,
      ...installLinkHistory(windowElem, (message) => {
        if (socketOpen) {
          windowElem.typstWebsocket.send(message);
        }
      }),
      ...installHubPage(windowElem),
    );

    return svgDoc;
  }

  // The address may name a label to land on, `…/#e-pv`: an editor following a
  // link into this document puts it there, on a new tab or on this one. The
  // server answers with an ordinary jump to the element carrying the label.
  // The label then leaves the address, so that a reload keeps the page where
  // it is and following the same link again changes the address again.
  function addressLabel(): string | null {
    if (location.hash.length <= 1) {
      return null;
    }
    try {
      return decodeURIComponent(location.hash.slice(1)) || null;
    } catch (_) {
      return null;
    }
  }
  let socketOpen = false;
  function landOnAddressLabel() {
    const label = addressLabel();
    if (label === null || !socketOpen) {
      return;
    }
    windowElem.typstWebsocket.send(`jump-label ${label}`);
    history.replaceState(history.state, "", location.pathname + location.search);
  }
  window.addEventListener("hashchange", landOnAddressLabel);

  function waitForServerThenReload() {
    const probe = () =>
      fetch(location.href, { cache: "no-store", method: "HEAD" })
        .then((res) => {
          if (res.ok) {
            location.reload();
          } else {
            hubProbeFailed(res);
            setTimeout(probe, 1000);
          }
        })
        .catch(() => {
          hubProbeFailed(undefined);
          setTimeout(probe, 1000);
        });
    setTimeout(probe, 500);
  }

  // A scroll request can arrive before the document, or the page it names, has
  // rendered: a preview that has just started, or a document that grew. Keep
  // the request and retry until the page is there; a newer request replaces
  // it.
  let latestLocation = 0;
  function scrollToLocation(page: number, x: number, y: number) {
    const token = ++latestLocation;
    let tries = 0;
    const attempt = () => {
      if (token !== latestLocation) {
        return;
      }
      const rootElem = document.getElementById("typst-app")?.firstElementChild;
      if (rootElem && windowElem.handleTypstLocation(rootElem, page, x, y)) {
        return;
      }
      if (++tries < 100) {
        setTimeout(attempt, 100);
      }
    };
    attempt();
  }

  // A reload keeps the zoom and the place: the browser's reload, and the page's
  // own when its server comes back. The page saves both as they change and as
  // it goes, and puts them back with its first render. In localStorage, so a
  // closed tab keeps them too; the origin is the document's port, and the key
  // names the document, because a port passes to another document when that
  // one's own port is taken.
  const viewKey = `typst-preview-view ${docKey}`;
  interface SavedView {
    scaleRatio: number;
    point: ViewPoint;
  }
  const keepsView = previewMode === PreviewMode.Doc && !isContentPreview;
  // Nothing is saved until the saved view is back: the first render, at the
  // top and unzoomed, would overwrite it.
  let viewRestored = false;

  function saveView(svgDoc: TypstDocument) {
    if (!keepsView || !viewRestored) {
      return;
    }
    const point = svgDoc.impl.captureViewPoint();
    if (point === undefined) {
      return;
    }
    const view: SavedView = { scaleRatio: svgDoc.impl.currentScaleRatio, point };
    try {
      localStorage.setItem(viewKey, JSON.stringify(view));
    } catch (_) {
      // storage unavailable: a reload starts at the top, unzoomed
    }
  }

  function loadView(): SavedView | undefined {
    try {
      const view = JSON.parse(localStorage.getItem(viewKey) || "null");
      const ratio = view?.scaleRatio;
      if (Number.isFinite(ratio) && ratio >= 0.1 && ratio <= 10 && view.point) {
        return view;
      }
    } catch (_) {
      // nothing usable saved
    }
    return undefined;
  }

  // The zoom applies before the first render, the place once its page has
  // rendered. A label in the address wins over the place, and so does a scroll
  // the editor sends, which ends the retries (scrollToLocation).
  function placeRestored() {
    viewRestored = true;
    hubViewRestored();
  }

  function restoreView(svgDoc: TypstDocument) {
    const view = keepsView ? loadView() : undefined;
    if (view === undefined) {
      placeRestored();
      if (keepsView) {
        hubFitCommonPage(svgDoc);
      }
      return;
    }
    svgDoc.impl.setScaleRatio(view.scaleRatio);
    if (addressLabel() !== null) {
      placeRestored();
      return;
    }
    const token = ++latestLocation;
    let tries = 0;
    const attempt = () => {
      if (token !== latestLocation) {
        placeRestored();
        return;
      }
      if (!svgDoc.impl.isRendering && svgDoc.impl.scrollToViewPoint(view.point)) {
        placeRestored();
        return;
      }
      // a minute: a phone can take many seconds over its first render
      if (++tries < 600) {
        setTimeout(attempt, 100);
      } else {
        placeRestored();
      }
    };
    attempt();
  }

  function setupSocket(svgDoc: TypstDocument): () => void {
    windowElem.documents.push(svgDoc);

    const batchMessageChannel = new Subject<ArrayBuffer>();
    let closeSocket: () => void;

    if (hub) {
      // A phone drops the connection whenever its screen locks; the page
      // connects again and goes on with its session (hub.ts).
      closeSocket = hubConnect(url, {
        deliver: (data) => batchMessageChannel.next(data),
        opened(sock, fresh) {
          windowElem.typstWebsocket = sock as any;
          socketOpen = true;
          if (fresh) {
            // the whole document; the page resets its own as it takes it
            sock.send("current");
          }
          landOnAddressLabel();
        },
        closed() {
          socketOpen = false;
        },
      });
    } else {
      $ws = webSocket<ArrayBuffer>({
        url,
        binaryType: "arraybuffer",
        serializer: (t) => t,
        deserializer: (event) => event.data,
        openObserver: {
          next: (e) => {
            const sock = e.target;
            console.log("WebSocket connection opened", sock);
            windowElem.typstWebsocket = sock as any;
            svgDoc.reset();
            windowElem.typstWebsocket.send("current");
            socketOpen = true;
            hubStatus(null);
            landOnAddressLabel();
          },
        },
        closeObserver: {
          next: (e) => {
            console.log("WebSocket connection closed", e);
            socketOpen = false;
            $ws?.unsubscribe();
            if (!disposed) {
              // The data plane is on a port of its own that changes with every
              // restart of the server, so reconnecting to `url` cannot succeed.
              // Wait for the page's own server to answer again and reload from
              // it; the reload picks up the new data plane. The zoom and the
              // place survive it (restoreView).
              waitForServerThenReload();
            }
          },
        },
      });
      $ws.subscribe({
        next: (data) => batchMessageChannel.next(data), // Called whenever there is a message from the server.
        error: (err) => console.log("WebSocket Error: ", err), // Called if at any point WebSocket API signals some kind of error.
        complete: () => console.log("complete"), // Called when connection is closed (for whatever reason).
      });
      closeSocket = () => $ws?.complete();
    }

    const dispose = () => {
      disposed = true;
      svgDoc.dispose();
      const index = windowElem.documents.indexOf(svgDoc);
      if (index >= 0) {
        windowElem.documents.splice(index, 1);
      }
      for (const sub of subsribes.splice(0, subsribes.length)) {
        sub.unsubscribe();
      }
      closeSocket();
    };

    subsribes.push(
      batchMessageChannel
        .pipe(buffer(batchMessageChannel.pipe(debounceTime(0))))
        .pipe(
          tap((dataList) => {
            console.log(`batch ${dataList.length} messages`);
          }),
        )
        .subscribe((dataList) => {
          dataList.map(processMessage);
        }),
    );

    function processMessage(data: ArrayBuffer) {
      if (!(data instanceof ArrayBuffer)) {
        if (data === NOT_AVAILABLE) {
          return;
        }

        console.error("WebSocket data is not a ArrayBuffer", data);
        return;
      }

      const buffer = data;
      const messageData = new Uint8Array(buffer);

      const message_idx = messageData.indexOf(COMMA[0]);
      const message = [
        dec.decode(messageData.slice(0, message_idx).buffer),
        messageData.slice(message_idx + 1),
      ];
      console.log("recv", message[0], messageData.length);
      // console.log(message[0], message[1].length);
      if (isContentPreview) {
        // whether to scroll to the content preview when user updates document
        const autoScrollContentPreview = true;
        if (!autoScrollContentPreview && message[0] === "jump") {
          return;
        }

        // "viewport": viewport change to document doesn't affect content preview
        // "partial-rendering": content previe always render partially
        // "cursor": currently not supported
        if (
          message[0] === "viewport" ||
          message[0] === "partial-rendering" ||
          message[0] === "cursor"
        ) {
          return;
        }
      }

      if (message[0] === "jump" || message[0] === "viewport") {
        const rootElem = document.getElementById("typst-app")?.firstElementChild;

        // todo: aware height padding
        let currentPageNumber = 1;
        if (previewMode === PreviewMode.Slide) {
          currentPageNumber = svgDoc.getPartialPageNumber();
        } else if (rootElem) {
          currentPageNumber = windowElem.currentPosition(rootElem)?.page || 1;
        }

        let positions = dec
          .decode((message[1] as any).buffer)
          .split(",")
          .map((t: string) => t.trim())
          .filter((t: string) => t.length > 0);

        // choose the page, x, y closest to the current page
        const [page, x, y] = positions.reduce(
          (acc, cur) => {
            const [page, x, y] = cur.split(" ").map(Number);
            const current_page = currentPageNumber;
            // If page distance is the same, choose the last one
            if (Math.abs(page - current_page) <= Math.abs(acc[0] - current_page)) {
              return [page, x, y];
            }
            return acc;
          },
          [Number.MAX_SAFE_INTEGER, 0, 0],
        );
        // console.log("resolved", page, x, y, "from", currentPageNumber);

        let pageToJump = page;
        if (pageToJump === Number.MAX_SAFE_INTEGER) {
          return;
        }

        if (previewMode === PreviewMode.Slide) {
          const pageSelector = document.getElementById("typst-page-selector") as
            | HTMLSelectElement
            | undefined;
          if (svgDoc.setPartialPageNumber(page)) {
            if (pageSelector) {
              pageSelector.value = page.toString();
            }
            // pageToJump = 1;
            // todo: hint location
            return;
          } else {
            return;
          }
        }

        /// Note: when it is really scrolled, it will trigger `svgDoc.addViewportChange`
        /// via `window.onscroll` event
        scrollToLocation(pageToJump, x, y);
        return;
      } else if (message[0] === "cursor") {
        // todo: aware height padding
        const [page, x, y] = dec
          .decode((message[1] as any).buffer)
          .split(" ")
          .map(Number);
        console.log("cursor", page, x, y);
        svgDoc.setCursor(page, x, y);
        svgDoc.addViewportChange(); // todo: synthesizing cursor event
        return;
      } else if (message[0] === "cursor-paths") {
        // todo: aware height padding
        const paths = JSON.parse(dec.decode((message[1] as any).buffer));
        console.log("cursor-paths", paths);
        svgDoc.impl.setCursorPaths(paths);
        return;
      } else if (message[0] === "partial-rendering") {
        console.log("Experimental feature: partial rendering enabled");
        // the connection's first message, before any page: a page of the Mac
        // keeps all its pages (hub.ts); the hub's keeps its window
        if (!hub) {
          hubWindowOff();
        }
        svgDoc.setPartialRendering(true);
        return;
      } else if (message[0] === "invert-colors") {
        const rawStrategy = dec.decode((message[1] as any).buffer).trim();
        const strategy =
          INVERT_COLORS_STRATEGY.find((t) => t === rawStrategy) ||
          (JSON.parse(rawStrategy) as StrategyMap);
        console.log("Experimental feature: invert colors strategy taken:", strategy);
        ensureInvertColors(document.getElementById("typst-app"), strategy);
        return;
      } else if (message[0] === "navigate") {
        hubNavigate(dec.decode(message[1] as Uint8Array));
        return;
      } else if (message[0] === "notices") {
        try {
          notices?.update(JSON.parse(dec.decode(message[1] as Uint8Array)));
        } catch (e) {
          console.error("notices", e);
        }
        return;
      } else if (message[0] === "outline") {
        try {
          toc?.update(JSON.parse(dec.decode(message[1] as Uint8Array)));
        } catch (e) {
          console.error("outline", e);
        }
        return;
      }

      if (handleHtmlPreviewFrame(message[0] as string, message[1] as Uint8Array, url, dec)) {
        return;
      }

      svgDoc.addChangement(message as any);
    }

    return dispose;
  }

  let plugin = createTypstRenderer();
  await plugin.init({ getModule: () => renderModule });

  return new Promise<() => void>((resolveDispose) =>
    plugin.runWithSession((kModule) /* module kernel from wasm */ => {
      return new Promise(async (kernelDispose) => {
        console.log("plugin initialized, build info:", await rendererBuildInfo());

        const svgDoc = createSvgDocument(kModule);
        // the pages near the view only (hub.ts); a slide shows one page anyway
        if (previewMode === PreviewMode.Doc && !isContentPreview) {
          hubWindowPages(svgDoc, windowElem);
        }
        restoreView(svgDoc);
        const wsDispose = setupSocket(svgDoc);

        // todo: plugin init and setup socket at the same time
        resolveDispose(() => {
          // dispose ws first
          wsDispose();
          hubWindowOff();
          // dispose kernel then
          kernelDispose(undefined);
        });
      });
    }),
  );
}

/** The strategy to set invert colors, see editors/vscode/package.json for enum descriptions */
const INVERT_COLORS_STRATEGY = ["never", "auto", "always"] as const;
/** The value of strategy constant */
type StrategyKey = (typeof INVERT_COLORS_STRATEGY)[number];
/** The map from element kinds to strategy */
type StrategyMap = Partial<Record<"rest" | "image", StrategyKey>>;

function ensureInvertColors(root: HTMLElement | null, strategy: StrategyKey | StrategyMap) {
  if (!root) {
    return;
  }

  // Uniforms type of strategy to `TargetMap`
  if (typeof strategy === "string") {
    strategy = { rest: strategy };
  }

  let autoDecision: { value: boolean } | undefined = undefined;
  /**
   * Handles invert colors mode based on a string enumerated strategy.
   * @param strategy - The strategy set by user.
   * @returns needInvertColor - Use or not use invert color.
   */
  const decide = (strategy: StrategyKey) => {
    switch (strategy) {
      case "never":
        return false;
      default:
        console.warn("Unknown invert-colors strategy:", strategy);
        return false;
      case "auto":
        return (autoDecision ||= { value: determineInvertColor() }).value;
      case "always":
        return true;
    }
  };

  root.classList.toggle("invert-colors", decide(strategy?.rest || "never"));
  root.classList.toggle("normal-image", !decide(strategy?.image || strategy?.rest || "never"));

  function determineInvertColor() {
    const vscodeAPI = typeof acquireVsCodeApi !== "undefined";

    if (vscodeAPI) {
      // vscode-dark, high-contrast, vscode-light
      const cls = document.body.classList;
      const themeIsDark =
        (cls.contains("vscode-dark") || cls.contains("vscode-high-contrast")) &&
        !cls.contains("vscode-light");

      if (themeIsDark) {
        console.log("invert-colors because detected by vscode theme", document.body.className);
        return true;
      }
    } else {
      // prefer dark mode
      if (window.matchMedia("(prefers-color-scheme: dark)").matches) {
        console.log("invert-colors because detected by (prefers-color-scheme: dark)");
        return true;
      }
    }

    console.log("doesn't invert-colors because none of dark mode detected");
    return false;
  }
}
