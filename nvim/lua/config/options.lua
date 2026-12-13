vim.opt.number = true
vim.opt.relativenumber = true

vim.opt.mouse = "a"

vim.opt.wrap = false
-- Marker shown at the start of wrapped continuation lines (only visible when wrap is on)
vim.opt.showbreak = "↪ "
vim.opt.winborder = "rounded"
-- Buffer borders
vim.opt.laststatus = 3

vim.opt.tabstop = 2
vim.opt.softtabstop = 2
vim.opt.shiftwidth = 2
vim.opt.expandtab = true

vim.opt.smartindent = true

-- Swap files stay enabled. They are what tells a second nvim that a file is
-- already being edited, and what makes crash recovery possible. They are kept
-- out of the working tree by pointing 'directory' at one central dir; the
-- trailing // folds the file's full path into the swap name, so the same name
-- in different directories cannot collide.
local swap_dir = vim.fn.stdpath("state") .. "/swap"
vim.fn.mkdir(swap_dir, "p")
vim.opt.directory = swap_dir .. "//"
vim.opt.backup = false
vim.opt.undodir = os.getenv("HOME") .. "/.vim/undodir"
vim.opt.undofile = true

vim.opt.hlsearch = false
vim.opt.incsearch = true

vim.opt.termguicolors = true

vim.opt.signcolumn = "yes"
vim.opt.scrolloff = 8
vim.opt.smoothscroll = true

-- Idle delay before the CursorHold work runs (gitsigns diff, diagnostics,
-- lualine). The default 4000 makes hover feel sticky; 30 ran a git subprocess
-- on every pause while typing.
vim.opt.updatetime = 100

-- Spell checking
vim.opt.spell = true
vim.opt.spelllang = { "en_us" }

-- Background
vim.api.nvim_set_hl(0, "Normal", { bg = "none" })
vim.api.nvim_set_hl(0, "NormalFloat", { bg = "none" })

-- "Smart" case searching
-- If all lower case, finds all
-- Any upper case letter makes it case sensitive
vim.opt.ignorecase = true
vim.opt.smartcase = true

vim.opt.completeopt = { "menuone", "noselect", "popup" }

vim.opt.cmdheight = 0 -- Hide cmdline, unless active; then overrides statusline
