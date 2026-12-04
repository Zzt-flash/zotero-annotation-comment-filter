/*
 * Annotation Comment Filter -- a tiny bootstrapped Zotero plugin (Zotero 7 / 9 / 10).
 *
 * Why a plugin: Zotero lists every annotation of a PDF as a child row under the
 * attachment in the items list. When an LLM / MinerU / translation plugin writes
 * dozens of bare highlights into a PDF, only a few of them carry a written comment
 * ("批注"), and the tree ends up being 95% noise. Zotero has no preference for it
 * (View -> "Hide Non-Matching Annotations" only drops rows that don't match the
 * current search), and its annotation sidebar selector can only filter by type,
 * colour, tag and author -- nothing about "has a comment".
 *
 * So the filter is done where the rows are produced. In Zotero 10 the items list is
 * a React tree; annotation children of an attachment come from
 *
 *     FileItemTreeRow.prototype.getChildItems()          (chrome/content/zotero/itemTreeRow.js)
 *
 * which simply returns `this.ref.getAnnotations()`. Patching that one prototype
 * method removes comment-less annotations from the items list and touches nothing
 * else: the PDF keeps its highlights, "Create Note from Annotations" still exports
 * everything, and the library database is never written to.
 *
 * The same trick fixes `isContainerEmpty()`, otherwise the attachment row would
 * still show an expander arrow over an empty list.
 *
 * Each main window has its own module loader instance (resource://zotero/require.js
 * is loaded per window), so the patch is applied per window, via the window's own
 * `require` (which is where the window's itemTree.js got its copy of the module
 * from). If that ever fails, the prototype is taken from a live row instead -- same
 * class object, no loader needed.
 *
 * UI: a checkbox in View -> 只显示有批注的注释, injected right after Zotero's own
 * "Hide Non-Matching Annotations" item. The state lives in the pref
 *
 *     extensions.annotation-comment-filter.enabled   (default: true)
 *
 * Uninstall: disable/remove the plugin. The checkpoint restores the two original
 * prototype methods and the menu checkbox disappears; no restart required.
 */

/* eslint-disable no-var */
if (typeof Zotero == "undefined") {
	var Zotero;
}

var AnnotationCommentFilter = {
	pluginID: "annotation-comment-filter@workbuddy",
	version: "1.0.0",

	/* global pref (not per-library): "true" here means "don't prefix with extensions.zotero." */
	PREF: "extensions.annotation-comment-filter.enabled",

	MENU_ITEM_ID: "annotation-comment-filter-menu-item",
	/* Zotero 10's own "Hide Non-Matching Annotations" checkbox -- our anchor */
	ANCHOR_ID: "view-menuitem-hide-context-annotation-rows",
	VIEW_POPUP_ID: "menu_viewPopup",

	/* marks a patched prototype so re-entering startup() can't double-wrap */
	PATCH_FLAG: "__annotationCommentFilterPatched",

	prefObserverID: null,
	patchedProtos: [],

	/* ------------------------------------------------------------------ *
	 * Strings
	 * ------------------------------------------------------------------ */
	strings() {
		var locale = String((Zotero && Zotero.locale) || "").toLowerCase();
		if (locale.indexOf("zh") === 0) {
			return {
				label: "只显示有批注的注释",
				tooltip: "隐藏没有批注（comment）的高亮；取消勾选恢复显示全部注释"
			};
		}
		return {
			label: "Show Only Annotations with Comments",
			tooltip: "Hide highlights that have no comment; uncheck to show all annotations"
		};
	},

	/* ------------------------------------------------------------------ *
	 * Preference / preference observer
	 * ------------------------------------------------------------------ */
	enabled() {
		try {
			return Zotero.Prefs.get(this.PREF, true) !== false;
		}
		catch (e) {
			return true;
		}
	},

	setEnabled(on) {
		try {
			Zotero.Prefs.set(this.PREF, !!on, true);
		}
		catch (e) {
			this.logError(e);
		}
	},

	/* Pref is the single source of truth: menu clicks and anything else that
	 * flips it (Config Editor, Actions & Tags, ...) land here. */
	startPrefObserver() {
		if (this.prefObserverID) return;
		try {
			this.prefObserverID = Zotero.Prefs.registerObserver(this.PREF, () => {
				try {
					this.syncAllMenus();
					this.refreshItemTrees();
					this.log("filter " + (this.enabled() ? "on" : "off"));
				}
				catch (e) {
					this.logError(e);
				}
			}, true);
		}
		catch (e) {
			this.logError(e);
		}
	},

	stopPrefObserver() {
		if (!this.prefObserverID) return;
		try {
			Zotero.Prefs.unregisterObserver(this.prefObserverID);
		}
		catch (e) {
			this.logError(e);
		}
		this.prefObserverID = null;
	},

	/* ------------------------------------------------------------------ *
	 * "Does this annotation have a written comment?"
	 *
	 * annotationComment is HTML (rich-text editor), and clearing a comment can
	 * leave markup behind ("<p></p>", "&nbsp;"), so strip tags before deciding.
	 * Whitespace-only comments count as empty -- that is what "no comment" looks
	 * like after typing and deleting.
	 * ------------------------------------------------------------------ */
	commentHasText(comment) {
		if (!comment) return false;
		var text = String(comment)
			.replace(/<[^>]*>/g, " ")
			.replace(/&nbsp;|&#160;/gi, " ")
			.replace(/&amp;/gi, "&")
			.replace(/\s+/g, " ")
			.trim();
		return text.length > 0;
	},

	isAnnotation(item) {
		try {
			return !!(item && typeof item.isAnnotation === "function" && item.isAnnotation());
		}
		catch (e) {
			return false;
		}
	},

	annotationHasComment(item) {
		try {
			return this.commentHasText(item.annotationComment);
		}
		catch (e) {
			return false;
		}
	},

	/* ------------------------------------------------------------------ *
	 * Getting at FileItemTreeRow for one window
	 * ------------------------------------------------------------------ */
	// Preferred: the window's own module loader. itemTree.js in that window got
	// its FileItemTreeRow from exactly this cache, so we patch the same class.
	fileRowProtoFromRequire(win) {
		try {
			if (typeof win.require !== "function") return null;
			var mod = win.require("zotero/itemTreeRow");
			var Cls = mod && (mod.FileItemTreeRow || (mod.default && mod.default.FileItemTreeRow));
			return (Cls && Cls.prototype) || null;
		}
		catch (e) {
			this.logError(e);
			return null;
		}
	},

	// Fallback: take the prototype of a live row. Rows of an open attachment are
	// the cheapest source; otherwise build a throwaway row for any attachment.
	fileRowProtoFromRow(win) {
		var provider = null;
		try {
			provider = win.ZoteroPane && win.ZoteroPane.itemsView && win.ZoteroPane.itemsView.rowProvider;
		}
		catch (e) {
			provider = null;
		}
		if (!provider) return null;

		try {
			var rows = provider.rows || [];
			for (var i = 0; i < rows.length; i++) {
				var ref = rows[i] && rows[i].ref;
				if (ref && typeof ref.isFileAttachment === "function" && ref.isFileAttachment()) {
					var proto = Object.getPrototypeOf(rows[i]);
					if (proto && typeof proto.getChildItems === "function") return proto;
				}
			}
		}
		catch (e) {
			this.logError(e);
		}

		return null;
	},

	// Last resort, used when nothing is expanded yet and require() is unavailable:
	// build a throwaway row for any attachment in the library. The row is never
	// inserted into the tree, so it is discarded immediately.
	async fileRowProtoFromAnyAttachment(win) {
		var provider = null;
		try {
			provider = win.ZoteroPane && win.ZoteroPane.itemsView && win.ZoteroPane.itemsView.rowProvider;
		}
		catch (e) {
			provider = null;
		}
		if (!provider || typeof provider.createRow !== "function") return null;

		try {
			var id = await Zotero.DB.valueQueryAsync(
				"SELECT IA.itemID FROM itemAttachments IA "
				+ "LEFT JOIN deletedItems DI ON DI.itemID = IA.itemID "
				+ "WHERE DI.itemID IS NULL LIMIT 1"
			);
			if (!id) return null;
			var item = Zotero.Items.get(id);
			if (!item) return null;
			var row = provider.createRow(item, 1, false);
			var proto = row && Object.getPrototypeOf(row);
			if (proto && typeof proto.getChildItems === "function") return proto;
		}
		catch (e) {
			this.logError(e);
		}
		return null;
	},

	/* ------------------------------------------------------------------ *
	 * The patch itself
	 * ------------------------------------------------------------------ */
	patchProto(proto) {
		if (!proto || proto[this.PATCH_FLAG]) return true;

		var self = this;
		var origGetChildItems = proto.getChildItems;
		var origIsContainerEmpty = proto.isContainerEmpty;
		if (typeof origGetChildItems !== "function") return false;

		proto.getChildItems = function (opts) {
			var items = origGetChildItems.call(this, opts);
			if (!self.enabled() || !items || !items.length) return items;
			try {
				return items.filter((item) => !self.isAnnotation(item) || self.annotationHasComment(item));
			}
			catch (e) {
				return items;
			}
		};

		proto.isContainerEmpty = function (opts) {
			var empty = typeof origIsContainerEmpty === "function"
				? origIsContainerEmpty.call(this, opts)
				: false;
			if (empty || !self.enabled()) return empty;
			try {
				var annotations = this.ref.getAnnotations(opts && opts.includeTrashed);
				return !annotations.some((annotation) => self.annotationHasComment(annotation));
			}
			catch (e) {
				return empty;
			}
		};

		proto[this.PATCH_FLAG] = true;
		proto.__annotationCommentFilterOrig = { getChildItems: origGetChildItems, isContainerEmpty: origIsContainerEmpty };
		this.patchedProtos.push(proto);
		this.log("patched FileItemTreeRow");
		return true;
	},

	unpatchProto(proto) {
		var orig = proto && proto.__annotationCommentFilterOrig;
		if (!orig) return;
		try {
			proto.getChildItems = orig.getChildItems;
			proto.isContainerEmpty = orig.isContainerEmpty;
		}
		catch (e) {
			this.logError(e);
		}
		delete proto[this.PATCH_FLAG];
		delete proto.__annotationCommentFilterOrig;
	},

	// Async only because the last-resort prototype lookup hits the database; the
	// normal path (window require) is synchronous.
	async patchWindow(win) {
		if (!win || win.closed) return false;
		var proto = this.fileRowProtoFromRequire(win) || this.fileRowProtoFromRow(win);
		if (proto && proto[this.PATCH_FLAG]) return true;
		if (!proto) proto = await this.fileRowProtoFromAnyAttachment(win);
		return this.patchProto(proto);
	},

	/* ------------------------------------------------------------------ *
	 * View menu checkbox
	 * ------------------------------------------------------------------ */
	ensureMenuItem(win) {
		var doc = win && win.document;
		if (!doc) return null;
		var popup = doc.getElementById(this.VIEW_POPUP_ID);
		if (!popup) return null;

		if (!popup.__annotationCommentFilterBound) {
			// Re-sync on every open: the checkbox also follows the pref when it is
			// changed elsewhere.
			popup.addEventListener("popupshowing", () => {
				try {
					this.ensureMenuItem(win);
				}
				catch (e) {
					this.logError(e);
				}
			});
			popup.__annotationCommentFilterBound = true;
		}

		var item = doc.getElementById(this.MENU_ITEM_ID);
		if (!item) {
			var anchor = doc.getElementById(this.ANCHOR_ID);
			item = doc.createXULElement("menuitem");
			item.id = this.MENU_ITEM_ID;
			item.setAttribute("type", "checkbox");
			var strings = this.strings();
			item.setAttribute("label", strings.label);
			item.setAttribute("tooltiptext", strings.tooltip);
			item.setAttribute("class", (anchor && anchor.getAttribute("class")) || "menu-type-library");
			item.addEventListener("command", () => {
				// XUL has already flipped the checkbox by now
				this.setEnabled(item.hasAttribute("checked"));
			});
			if (anchor && anchor.parentNode) {
				anchor.parentNode.insertBefore(item, anchor.nextSibling);
			}
			else {
				popup.appendChild(item);
			}
		}

		if (this.enabled()) item.setAttribute("checked", "true");
		else item.removeAttribute("checked");
		return item;
	},

	syncAllMenus() {
		var wins = Zotero.getMainWindows();
		for (var i = 0; i < wins.length; i++) {
			if (!wins[i] || wins[i].closed) continue;
			try {
				this.ensureMenuItem(wins[i]);
			}
			catch (e) {
				this.logError(e);
			}
		}
	},

	/* ------------------------------------------------------------------ *
	 * Rebuild the items list so the change is visible immediately.
	 * refresh() closes and re-opens every open container, which re-runs
	 * getChildItems() -- see CollectionViewItemTreeRowProvider._refresh().
	 * ------------------------------------------------------------------ */
	refreshItemTrees() {
		var wins = Zotero.getMainWindows();
		for (var i = 0; i < wins.length; i++) {
			try {
				var view = wins[i] && wins[i].ZoteroPane && wins[i].ZoteroPane.itemsView;
				if (view && typeof view.refresh === "function") view.refresh();
			}
			catch (e) {
				this.logError(e);
			}
		}
	},

	/* Fresh at app start there is nothing to rebuild (rows are created lazily when
	 * an attachment is expanded). After installing or re-enabling the plugin while
	 * a tree is already expanded, the annotation rows are on screen and have to go
	 * -- detect exactly that case instead of refreshing on every start. */
	refreshIfAnnotationRowsVisible() {
		var wins = Zotero.getMainWindows();
		for (var i = 0; i < wins.length; i++) {
			try {
				var view = wins[i] && wins[i].ZoteroPane && wins[i].ZoteroPane.itemsView;
				var rows = (view && view.rowProvider && view.rowProvider.rows) || [];
				var hasAnnotationRow = rows.some((row) => row && this.isAnnotation(row.ref));
				if (hasAnnotationRow && this.enabled() && typeof view.refresh === "function") view.refresh();
			}
			catch (e) {
				this.logError(e);
			}
		}
	},

	/* ------------------------------------------------------------------ *
	 * Lifecycle
	 * ------------------------------------------------------------------ */
	onWindow(win) {
		if (!win || win.closed) return;
		try {
			this.patchWindow(win).catch((e) => this.logError(e));
		}
		catch (e) {
			this.logError(e);
		}
		try {
			this.ensureMenuItem(win);
		}
		catch (e) {
			this.logError(e);
		}
	},

	log(msg) {
		try {
			Zotero.debug("[annotation-comment-filter] " + msg);
		}
		catch (e) {}
	},

	logError(e) {
		try {
			Zotero.logError(e);
		}
		catch (err) {}
	}
};

function startup({ id, version, rootURI }, reason) {
	try {
		Zotero.initializationPromise.then(() => {
			AnnotationCommentFilter.startPrefObserver();
			var wins = Zotero.getMainWindows();
			for (var i = 0; i < wins.length; i++) {
				AnnotationCommentFilter.onWindow(wins[i]);
			}
			// Views may still be loading at this point; retry once shortly after.
			setTimeout(() => {
				try {
					AnnotationCommentFilter.syncAllMenus();
					var again = Zotero.getMainWindows();
					for (var j = 0; j < again.length; j++) {
						AnnotationCommentFilter.patchWindow(again[j]).catch((e) => AnnotationCommentFilter.logError(e));
					}
					AnnotationCommentFilter.refreshIfAnnotationRowsVisible();
				}
				catch (e) {
					AnnotationCommentFilter.logError(e);
				}
			}, 1500);
			AnnotationCommentFilter.log("started v" + AnnotationCommentFilter.version);
		});
	}
	catch (e) {
		AnnotationCommentFilter.logError(e);
	}
}

function onMainWindowLoad({ window }) {
	try {
		AnnotationCommentFilter.onWindow(window);
	}
	catch (e) {
		AnnotationCommentFilter.logError(e);
	}
}

function onMainWindowUnload({ window }) {
	try {
		var item = window && window.document && window.document.getElementById(AnnotationCommentFilter.MENU_ITEM_ID);
		if (item) item.remove();
	}
	catch (e) {
		AnnotationCommentFilter.logError(e);
	}
}

function shutdown(data, reason) {
	AnnotationCommentFilter.stopPrefObserver();
	AnnotationCommentFilter.patchedProtos.forEach((proto) => AnnotationCommentFilter.unpatchProto(proto));
	AnnotationCommentFilter.patchedProtos = [];
	try {
		AnnotationCommentFilter.refreshItemTrees();
	}
	catch (e) {
		AnnotationCommentFilter.logError(e);
	}
	try {
		var wins = Zotero.getMainWindows();
		for (var i = 0; i < wins.length; i++) {
			var item = wins[i].document.getElementById(AnnotationCommentFilter.MENU_ITEM_ID);
			if (item) item.remove();
		}
	}
	catch (e) {
		AnnotationCommentFilter.logError(e);
	}
}

function install(data, reason) {}

function uninstall(data, reason) {}
