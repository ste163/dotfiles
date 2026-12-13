vim.pack.add({
	{
		src = "https://github.com/neovim/nvim-lspconfig",
		version = "4d363f93c3581b9212a24f7a830d7590b3f050af", -- v2.12.0
	},
	{
		src = "https://github.com/mason-org/mason.nvim",
		version = "2a6940af80375532e5e9e7c1f2fc6319a1b7a69d", -- v2.3.1
	},
	{
		src = "https://github.com/mason-org/mason-lspconfig.nvim",
		version = "a5671269a1ddfa7790cdf97c14e600e269da550f", -- v2.3.0
	},
})

-- Package manger for LSPs
require("mason").setup({
	ui = {
		icons = {
			package_installed = "✓",
			package_pending = "➜",
			package_uninstalled = "✗",
		},
	},
})

-- lua_ls defaults know vanilla Lua only, so every config file gets
-- `undefined global: vim` and no vim.* types. Point it at Neovim's runtime:
-- real API types from VIMRUNTIME, `vim` as a known global, LuaJIT as the
-- runtime, and no third-party noise. Canonical block from :h lspconfig.
-- Must run BEFORE mason-lspconfig's automatic_enable so the override is in
-- place when the server gets enabled (see :h lspconfig-nvim-0.11).
vim.lsp.config("lua_ls", {
	settings = {
		Lua = {
			runtime = { version = "LuaJIT" },
			diagnostics = { globals = { "vim" } },
			workspace = {
				library = { vim.env.VIMRUNTIME },
				checkThirdParty = false,
			},
			telemetry = { enable = false },
		},
	},
})

-- Tailwind gets no server unless the project actually configures it.
--
-- The bundled root_dir list ends with '.git' as a deliberate fallback for
-- Tailwind v4, where a config file is optional. The side effect is that any
-- git repository holding a CSS or JSX file gets a tailwind server, whether or
-- not it has anything to do with tailwind -- dotfiles included. Replacing
-- root_dir with a config-file-only lookup removes that: nothing found means no
-- root, and with workspace_required the server never starts.
--
-- Consequence worth knowing: a Tailwind v4 project carries no config file.
-- Upstream handles that by inserting a package.json that mentions
-- 'tailwindcss' into the root marker list (lspconfig util.insert_package_json,
-- a plain text match on the nearest package.json). Same rule here: config
-- file first, then a package.json that names the dependency up the tree.
vim.lsp.config("tailwindcss", {
	root_dir = function(bufnr, on_dir)
		local fname = vim.api.nvim_buf_get_name(bufnr)
		local found = vim.fs.find({
			"tailwind.config.js",
			"tailwind.config.cjs",
			"tailwind.config.mjs",
			"tailwind.config.ts",
			"postcss.config.js",
			"postcss.config.cjs",
			"postcss.config.mjs",
			"postcss.config.ts",
		}, { path = fname, upward = true })[1]
		if found then
			on_dir(vim.fs.dirname(found))
			return
		end
		local pkg = vim.fs.find({ "package.json", "package.json5" }, { path = fname, upward = true, type = "file" })[1]
		if not pkg then
			return
		end
		local ok, lines = pcall(vim.fn.readfile, pkg)
		if ok and table.concat(lines, "\n"):find("tailwindcss", 1, true) then
			on_dir(vim.fs.dirname(pkg))
		end
	end,
})

-- Auto install and enable lsps
require("mason-lspconfig").setup({
	automatic_enable = {
		"ts_ls",
		"html",
		"cssls",
		"tailwindcss",
		"lua_ls",
		"eslint",
		"jsonls",
		"pyright",
	},
})


-- Enable built-in LSP completion. Fires once per LSP client attach.
vim.api.nvim_create_autocmd("LspAttach", {
	group = vim.api.nvim_create_augroup("my.lsp", {}),
	callback = function(ev)
		local client = assert(vim.lsp.get_client_by_id(ev.data.client_id))
		if client:supports_method("textDocument/completion") then
			-- Trigger completion on every keypress.
			local chars = {}
			for i = 32, 126 do
				table.insert(chars, string.char(i))
			end
			client.server_capabilities.completionProvider.triggerCharacters = chars
			vim.lsp.completion.enable(true, client.id, ev.buf, { autotrigger = true })
		end
	end,
})

-- Setup icons
local severity = vim.diagnostic.severity

vim.diagnostic.config({
	signs = {
		text = {
			[severity.ERROR] = " ",
			[severity.WARN] = " ",
			[severity.HINT] = "󰠠 ",
			[severity.INFO] = " ",
		},
	},
})
