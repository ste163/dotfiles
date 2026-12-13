-- Stop language servers that have had no buffer attached for a while.
--
-- Once started, a server normally lives until Neovim exits, even after the
-- last buffer of its filetype is gone. A client already tracks what it is
-- attached to (client.attached_buffers, keyed by buffer), so "idle" needs no
-- bookkeeping of its own: it is an empty attached_buffers table.
--
-- Measured on this machine: stop ~7ms, and the next matching buffer re-attaches
-- in ~100-200ms. A stopped client does re-attach. Cheap for servers opened
-- occasionally; not worth it for ts_ls, which hands its work to tsserver and
-- forces a program rebuild when it restarts.
--
-- Usage: require("config.lsp-idle").setup({ idle_ms = 60000, exempt = { ts_ls = true } })

local M = {}

---@class config.LspIdleOpts
---@field idle_ms? integer  milliseconds a client may sit with zero buffers
---@field exempt? table<string, boolean>  server names that are never stopped

---@type table<integer, table> client id -> one-shot uv timer
local timers = {}

-- Clients we have already decided to stop. Their own LspDetach must not arm a
-- new timer, and client ids are not reused within a session.
---@type table<integer, boolean>
local stopping = {}

local idle_ms = 60 * 1000
local exempt = {}

local function cancel(client_id)
	local timer = timers[client_id]
	if not timer then
		return
	end
	timer:stop()
	timer:close()
	timers[client_id] = nil
end

local function is_idle(client)
	return next(client.attached_buffers) == nil
end

local function arm(client)
	if exempt[client.name] or timers[client.id] or stopping[client.id] then
		return
	end
	local timer = vim.uv.new_timer()
	timers[client.id] = timer
	timer:start(idle_ms, 0, vim.schedule_wrap(function()
		if timers[client.id] == timer then
			timers[client.id] = nil
		end
		timer:stop()
		timer:close()

		-- Re-check: the client may have exited, or a buffer may have attached
		-- during the tick that queued this callback.
		local live = vim.lsp.get_client_by_id(client.id)
		if not live or not is_idle(live) then
			return
		end
		stopping[client.id] = true
		live:stop() -- graceful; escalates to force after exit_timeout
	end))
end

---@param opts? config.LspIdleOpts
function M.setup(opts)
	opts = opts or {}
	idle_ms = opts.idle_ms or idle_ms
	exempt = opts.exempt or exempt

	local group = vim.api.nvim_create_augroup("UserLspIdleStop", { clear = true })

	-- In use again: drop any pending stop.
	vim.api.nvim_create_autocmd("LspAttach", {
		group = group,
		callback = function(ev)
			cancel(ev.data.client_id)
		end,
	})

	vim.api.nvim_create_autocmd("LspDetach", {
		group = group,
		callback = function(ev)
			-- Do NOT test idleness here. When LspDetach fires, the client's
			-- attached_buffers still lists the buffer being detached
			-- (verified: {1} inside the callback, {} a moment later), so an
			-- immediate check would never see the last buffer leave. Defer
			-- one tick so Neovim has finished updating its own bookkeeping.
			local client_id = ev.data.client_id
			vim.schedule(function()
				if stopping[client_id] then
					return
				end
				local client = vim.lsp.get_client_by_id(client_id)
				if client and is_idle(client) then
					arm(client)
				end
			end)
		end,
	})
end

return M
