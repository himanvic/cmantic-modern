# <img src="media/icon.png" width="48" alt="C-mantic Modern" align="absmiddle"> C-mantic Modern

Modern C/C++ code generation and refactorings for VS Code & Open VSX editors — an actively maintained fork of [BigBahss/vscode-cmantic](https://github.com/BigBahss/vscode-cmantic) (v0.9.0).

**C-mantic Modern** provides code generation and refactorings for C and C++ (including C++20/23, C++ Modules, and draft C++26 syntax). Relevant code actions appear via the light-bulb menu 💡, `Refactor...` / `Source Actions...` in the editor context menu, the Command Palette, or keyboard shortcuts.

## What's New in v1.0.0

- **C++20 Three-Way Comparison (`operator<=>`):** Generate defaulted or custom spaceship operators with automatic `#include <compare>`.
- **C++23 Support:** Deducing `this` (explicit object parameters), multidimensional `operator[]` / `static operator()`, and **`std::formatter<T>`** specialization generation with automatic `#include <format>` (placed inside `#ifndef`/`#endif` header guards when present).
- **C++ Modules Support:** Recognizes module interface files (`.ixx`, `.cppm`, `.mpp`, `.mxx`), adds the **Add Import** source action (`import <header>;` / `import module_name;` / `export import module_name;`), strips `export` on out-of-line definitions, and places definitions below `module :private;`.
- **C++26 Draft / Preview Syntax Support:** Handles `= delete("reason")`, contract specifiers (`pre`/`post`/`contract_assert`), static reflection (`^^`, nested `[: :]`), pack indexing (`T...[0]`), and `_` placeholder variables.
- **Improved `clangd`, `cpptools` & `ccls` Reliability:** Fixes `selectionRange` handling with modern `ms-vscode.cpptools`, prevents empty `{ }` definitions, fixes signature sync (`Update Function Signature`) with `clangd`, and eliminates high-CPU `rg` spikes via bounded workspace caching.
- **Windows & Parsing Fixes:** Normalizes CRLF/LF line endings, uses case-insensitive Windows drive-letter and extension matching, and handles multiline `/* */` block comments cleanly.

## Features at a Glance

- **Add Definition** (in matching source file, current file, or batch `Add Definitions...`)
- **Add Declaration**
- **Update Function Signature** (sync declaration and definition changes)
- **Move Definition** (to matching source file, or into/out of class body)
- **Generate Getters and Setters** (with `bool` `is*` prefix support and configurable placement)
- **Generate std::formatter\<T\> Specialization** (`<format>`)
- **Generate Three-Way Comparison Operator (`<=>`)**
- **Generate Equality Operators (`==`, `!=`)**
- **Generate Relational Operators (`<`, `>`, `<=`, `>=`)**
- **Generate Stream Output Operator (`<<`)**
- **Create Matching Source File**
- **Add / Amend Header Guard** (`#ifndef`/`#define`, `#pragma once`, or both)
- **Add Include**
- **Add Import** (for C++20/23/26 module units)
- **Switch Header/Source in Workspace**

## Examples

### Refactor Menu
![Refactor Menu](media/refactor-menu.png)

### Generate C++20 Three-Way Comparison (`operator<=>`)
![Generate operator<=>](media/spaceship-operator.png)

### Generate C++23 `std::formatter<T>` Specialization
![Generate std::formatter<T>](media/formatter.png)

## Requirements

Requires a C/C++ language server extension (IntelliSense) for full functionality, such as:

- [clangd](https://marketplace.visualstudio.com/items?itemName=llvm-vs-code-extensions.vscode-clangd) (`llvm-vs-code-extensions.vscode-clangd`)
- [C/C++](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools) (`ms-vscode.cpptools`)
- [ccls](https://marketplace.visualstudio.com/items?itemName=ccls-project.ccls) (`ccls-project.ccls`)

## Troubleshooting & Tips

- If code actions do not appear, verify that your C/C++ language server is active by checking that symbols show up in the **Outline** view and that **Go to Definition** / **Go to Declaration** work.
- Because code actions depend on language server updates, lowering the language server's update delay can make suggestions appear faster:
  - For `C/C++` (`ms-vscode.cpptools`): lower `C_Cpp: Intelli Sense Update Delay` (default `2000ms`).
  - For `ccls` (`ccls-project.ccls`): lower `Status Update Interval` (default `2000ms`).

## Issues and Feedback

Found a bug or want to request a feature? Open an [Issue](https://github.com/himanvic/cmantic-modern/issues) on GitHub and include which C/C++ language server (`clangd`, `cpptools`, or `ccls`) you are using. Pull requests are welcome.

## Credits & License

- **Original Creator:** Tyler Dennis — [BigBahss/vscode-cmantic](https://github.com/BigBahss/vscode-cmantic) (v0.9.0, MIT License).
- **Modernization & Maintainer:** [himanvic](https://github.com/himanvic) — **C-mantic Modern** (C++20/23, draft C++26, C++ Modules, Windows & `clangd` improvements). Contact: [himanvic.dev+github@gmail.com](mailto:himanvic.dev+github@gmail.com).

Released under the [MIT License](LICENSE).
