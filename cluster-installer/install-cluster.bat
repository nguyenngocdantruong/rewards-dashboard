@echo off
setlocal EnableExtensions EnableDelayedExpansion
title Rewards Cluster Installer (No Git / No Docker)

set "BOT_VERSION=v4.3.2"
set "BOT_ZIP_URL=https://github.com/TheNetsky/Microsoft-Rewards-Script/archive/refs/tags/%BOT_VERSION%.zip"
set "DASHBOARD_ZIP_URL=https://github.com/nguyenngocdantruong/rewards-dashboard/archive/refs/heads/main.zip"
set "NODE_FALLBACK_ZIP=node-v24.23.0-win-x64.zip"

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"
set "INSTALL_DIR=%SCRIPT_DIR%\rewards-cluster"
set "TMP_DIR=%INSTALL_DIR%\_tmp"
set "RUNTIME_NODE_DIR=%INSTALL_DIR%\runtime\node"
set "BOT_DIR=%INSTALL_DIR%\bot"
set "DASHBOARD_DIR=%INSTALL_DIR%\dashboard"

echo ============================================================
echo   MICROSOFT REWARDS CLUSTER INSTALLER (WINDOWS)
echo   No Git ^| No Docker ^| Auto-skip existing components
echo ============================================================
echo.
echo Install folder: "%INSTALL_DIR%"
echo.

where curl.exe >nul 2>&1
if errorlevel 1 (
    echo [ERROR] curl.exe not found. Please run on Windows 10/11.
    pause
    exit /b 1
)

if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"
if not exist "%TMP_DIR%" mkdir "%TMP_DIR%"

REM ============================================================
REM [1/5] CHECK OR INSTALL NODE.JS >= 24
REM ============================================================
echo [1/5] Checking Node.js (requires v24+)...

set "NODE_EXE="
set "NPM_CMD="
set "NPX_CMD="
set "NODE_SOURCE="

if exist "%RUNTIME_NODE_DIR%\node.exe" (
    call :check_node_exe "%RUNTIME_NODE_DIR%\node.exe"
    if defined NODE_OK (
        set "NODE_EXE=%RUNTIME_NODE_DIR%\node.exe"
        set "NPM_CMD=%RUNTIME_NODE_DIR%\npm.cmd"
        set "NPX_CMD=%RUNTIME_NODE_DIR%\npx.cmd"
        set "NODE_SOURCE=portable"
        set "PATH=%RUNTIME_NODE_DIR%;%PATH%"
        echo       [SKIP] Reusing local portable Node.js !NODE_VER!
    )
)

if not defined NODE_EXE (
    for /f "delims=" %%I in ('where node.exe 2^>nul') do (
        if not defined NODE_EXE (
            call :check_node_exe "%%~I"
            if defined NODE_OK (
                set "NODE_EXE=%%~I"
                for %%D in ("%%~dpI.") do (
                    set "NPM_CMD=%%~fD\npm.cmd"
                    set "NPX_CMD=%%~fD\npx.cmd"
                )
                set "NODE_SOURCE=system"
                echo       [SKIP] Reusing system Node.js !NODE_VER! - "%%~I"
            )
        )
    )
)

if not defined NODE_EXE (
    echo       Node.js v24+ not found. Downloading Node.js 24 Portable...
    set "NODE_ZIP_NAME="
    curl.exe -fsSL "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt" -o "%TMP_DIR%\node-shasums.txt" >nul 2>&1
    if exist "%TMP_DIR%\node-shasums.txt" (
        for /f "tokens=2" %%F in ('findstr /I "win-x64.zip" "%TMP_DIR%\node-shasums.txt"') do (
            set "NODE_ZIP_NAME=%%F"
        )
    )
    if not defined NODE_ZIP_NAME set "NODE_ZIP_NAME=%NODE_FALLBACK_ZIP%"
    set "NODE_URL=https://nodejs.org/dist/latest-v24.x/!NODE_ZIP_NAME!"
    echo       Downloading !NODE_URL! ...
    curl.exe -fL --progress-bar "!NODE_URL!" -o "%TMP_DIR%\node.zip"
    if errorlevel 1 (
        echo [ERROR] Failed to download Node.js portable zip.
        pause
        exit /b 1
    )
    echo       Extracting Node.js portable...
    if exist "%TMP_DIR%\node-extract" rmdir /s /q "%TMP_DIR%\node-extract"
    mkdir "%TMP_DIR%\node-extract"
    call :extract_zip "%TMP_DIR%\node.zip" "%TMP_DIR%\node-extract"
    if errorlevel 1 (
        echo [ERROR] Failed to extract Node.js zip.
        pause
        exit /b 1
    )
    if exist "%RUNTIME_NODE_DIR%" rmdir /s /q "%RUNTIME_NODE_DIR%"
    mkdir "%INSTALL_DIR%\runtime" >nul 2>&1
    for /d %%D in ("%TMP_DIR%\node-extract\node-*") do (
        move "%%~D" "%RUNTIME_NODE_DIR%" >nul
    )
    if not exist "%RUNTIME_NODE_DIR%\node.exe" (
        echo [ERROR] node.exe not found after extraction.
        pause
        exit /b 1
    )
    set "NODE_EXE=%RUNTIME_NODE_DIR%\node.exe"
    set "NPM_CMD=%RUNTIME_NODE_DIR%\npm.cmd"
    set "NPX_CMD=%RUNTIME_NODE_DIR%\npx.cmd"
    set "NODE_SOURCE=portable"
    echo       [OK] Installed Node.js portable to "%RUNTIME_NODE_DIR%"
)
for %%D in ("%NODE_EXE%") do set "PATH=%%~dpD;%PATH%"
echo.

REM ============================================================
REM [2/5] DOWNLOAD & BUILD BOT ENGINE
REM ============================================================
echo [2/5] Setting up Bot Engine (Microsoft-Rewards-Script %BOT_VERSION%)...

if exist "%BOT_DIR%\package.json" (
    echo       [SKIP] Bot source already exists in "%BOT_DIR%"
) else (
    echo       Downloading Bot Engine %BOT_VERSION%...
    curl.exe -fL --progress-bar "%BOT_ZIP_URL%" -o "%TMP_DIR%\bot.zip"
    if errorlevel 1 (
        echo [ERROR] Failed to download Bot Engine zip.
        pause
        exit /b 1
    )
    if exist "%TMP_DIR%\bot-extract" rmdir /s /q "%TMP_DIR%\bot-extract"
    mkdir "%TMP_DIR%\bot-extract"
    call :extract_zip "%TMP_DIR%\bot.zip" "%TMP_DIR%\bot-extract"
    if errorlevel 1 (
        echo [ERROR] Failed to extract Bot Engine zip.
        pause
        exit /b 1
    )
    for /d %%D in ("%TMP_DIR%\bot-extract\*") do (
        move "%%~D" "%BOT_DIR%" >nul
    )
    if not exist "%BOT_DIR%\package.json" (
        echo [ERROR] Bot Engine package.json missing after extraction.
        pause
        exit /b 1
    )
    echo       [OK] Bot Engine source ready.
)

pushd "%BOT_DIR%"
if exist "%BOT_DIR%\node_modules\patchright" (
    echo       [SKIP] Bot dependencies already installed.
) else (
    echo       Installing Bot dependencies via npm install...
    call "%NPM_CMD%" install --no-audit --no-fund
    if errorlevel 1 (
        popd
        echo [ERROR] npm install failed for Bot Engine.
        pause
        exit /b 1
    )
)

if exist "%BOT_DIR%\dist\index.js" (
    echo       [SKIP] Bot build dist\index.js already exists.
) else (
    echo       Building Bot Engine via npm run build...
    call "%NPM_CMD%" run build
    if errorlevel 1 (
        popd
        echo [ERROR] npm run build failed for Bot Engine.
        pause
        exit /b 1
    )
)

set "HAS_CHROMIUM="
for /d %%C in ("%LOCALAPPDATA%\ms-playwright\chromium-*") do (
    set "HAS_CHROMIUM=1"
)
if defined HAS_CHROMIUM (
    echo       [SKIP] Playwright/Patchright Chromium already installed in "%LOCALAPPDATA%\ms-playwright".
) else (
    echo       Installing Chromium browser via npx patchright install chromium...
    call "%NPX_CMD%" patchright install chromium
    if errorlevel 1 (
        popd
        echo [ERROR] Failed to install Chromium via patchright.
        pause
        exit /b 1
    )
)

if not exist "%BOT_DIR%\config.json" (
    if exist "%BOT_DIR%\config.example.json" (
        copy /y "%BOT_DIR%\config.example.json" "%BOT_DIR%\config.json" >nul
        echo       [OK] Created default bot\config.json from config.example.json
    )
)
if not exist "%BOT_DIR%\accounts.json" (
    if exist "%BOT_DIR%\accounts.example.json" (
        copy /y "%BOT_DIR%\accounts.example.json" "%BOT_DIR%\accounts.json" >nul
        echo       [OK] Created default bot\accounts.json from accounts.example.json
    )
)
popd
echo.

REM ============================================================
REM [3/5] DOWNLOAD CLUSTER DASHBOARD
REM ============================================================
echo [3/5] Setting up Cluster Dashboard (rewards-dashboard)...

if exist "%DASHBOARD_DIR%\server.js" (
    echo       [SKIP] Cluster Dashboard already exists in "%DASHBOARD_DIR%"
) else (
    echo       Downloading Cluster Dashboard from GitHub...
    curl.exe -fL --progress-bar "%DASHBOARD_ZIP_URL%" -o "%TMP_DIR%\repo.zip"
    if errorlevel 1 (
        echo [ERROR] Failed to download rewards-dashboard repo zip.
        pause
        exit /b 1
    )
    if exist "%TMP_DIR%\repo-extract" rmdir /s /q "%TMP_DIR%\repo-extract"
    mkdir "%TMP_DIR%\repo-extract"
    call :extract_zip "%TMP_DIR%\repo.zip" "%TMP_DIR%\repo-extract"
    if errorlevel 1 (
        echo [ERROR] Failed to extract rewards-dashboard zip.
        pause
        exit /b 1
    )
    for /d %%D in ("%TMP_DIR%\repo-extract\*") do (
        if exist "%%~D\rewards-dashboard\server.js" (
            move "%%~D\rewards-dashboard" "%DASHBOARD_DIR%" >nul
        )
    )
    if not exist "%DASHBOARD_DIR%\server.js" (
        echo [ERROR] rewards-dashboard\server.js not found after extraction.
        pause
        exit /b 1
    )
    echo       [OK] Cluster Dashboard ready - zero npm dependencies.
)
echo.

REM ============================================================
REM [4/5] CONFIGURE .ENV FILES
REM ============================================================
echo [4/5] Configuring environment files (.env)...

if exist "%BOT_DIR%\.env" if exist "%DASHBOARD_DIR%\.env" (
    echo       [SKIP] Existing bot\.env and dashboard\.env found. Keeping your settings.
    goto :after_env
)

set "DEFAULT_TITLE=%COMPUTERNAME%"
set "DEFAULT_PORT=8890"
set "DEFAULT_API_PORT=3010"
set "DEFAULT_TZ=Asia/Ho_Chi_Minh"

echo       Press Enter to accept default values:
set /p "INPUT_TITLE=      Cluster display name [%DEFAULT_TITLE%]: "
if not defined INPUT_TITLE set "INPUT_TITLE=%DEFAULT_TITLE%"

set /p "INPUT_PORT=      Dashboard port [%DEFAULT_PORT%]: "
if not defined INPUT_PORT set "INPUT_PORT=%DEFAULT_PORT%"

set /p "INPUT_API_PORT=      Bot Control API port [%DEFAULT_API_PORT%]: "
if not defined INPUT_API_PORT set "INPUT_API_PORT=%DEFAULT_API_PORT%"

set /p "INPUT_TZ=      Timezone [%DEFAULT_TZ%]: "
if not defined INPUT_TZ set "INPUT_TZ=%DEFAULT_TZ%"

for /f "delims=" %%T in ('node.exe -e "console.log(require('crypto').randomBytes(24).toString('hex'))"') do set "GEN_TOKEN=%%T"
if not defined GEN_TOKEN set "GEN_TOKEN=rewards-cluster-token-change-me"

if not exist "%BOT_DIR%\.env" (
    (
        echo TZ=%INPUT_TZ%
        echo NODE_ENV=production
        echo API_HOST=127.0.0.1
        echo API_PORT=%INPUT_API_PORT%
        echo API_TOKEN=%GEN_TOKEN%
        echo API_ALLOW_CONFIG_WRITE=true
        echo API_ALLOW_CONFIG_REVEAL=true
        echo API_ALLOW_SCHEDULE_WRITE=true
    ) > "%BOT_DIR%\.env"
    echo       [OK] Created "%BOT_DIR%\.env"
)

if not exist "%DASHBOARD_DIR%\.env" (
    (
        echo PORT=%INPUT_PORT%
        echo TZ=%INPUT_TZ%
        echo DASHBOARD_TITLE=%INPUT_TITLE%
        echo CONTROL_API_URL=http://127.0.0.1:%INPUT_API_PORT%
        echo CONTROL_API_TOKEN=%GEN_TOKEN%
        echo DATA_DIR=./data
    ) > "%DASHBOARD_DIR%\.env"
    echo       [OK] Created "%DASHBOARD_DIR%\.env"
)

:after_env
echo.

REM ============================================================
REM [5/5] GENERATE START / STOP / UPDATE SCRIPTS
REM ============================================================
echo [5/5] Creating start-cluster.bat, stop-cluster.bat, update-cluster.bat...

(
    echo @echo off
    echo setlocal EnableExtensions EnableDelayedExpansion
    echo set "BASE_DIR=%%~dp0"
    echo if "%%BASE_DIR:~-1%%"=="\" set "BASE_DIR=%%BASE_DIR:~0,-1%%"
    echo.
    echo set "NODE_EXE="
    echo if exist "%%BASE_DIR%%\runtime\node\node.exe" (
    echo     set "NODE_EXE=%%BASE_DIR%%\runtime\node\node.exe"
    echo     set "PATH=%%BASE_DIR%%\runtime\node;%%PATH%%"
    echo ^) else (
    echo     for /f "delims=" %%%%I in ^('where node.exe 2^^^>nul'^) do if not defined NODE_EXE set "NODE_EXE=%%%%~I"
    echo ^)
    echo if not defined NODE_EXE (
    echo     echo [ERROR] Node.js not found. Please run install-cluster.bat again.
    echo     pause
    echo     exit /b 1
    echo ^)
    echo.
    echo for %%%%D in ^("%%NODE_EXE%%"^) do set "PATH=%%%%~dpD;%%PATH%%"
    echo.
    echo set "DASH_PORT=8890"
    echo if exist "%%BASE_DIR%%\dashboard\.env" (
    echo     for /f "usebackq tokens=1,2 delims==" %%%%A in ^("%%BASE_DIR%%\dashboard\.env"^) do (
    echo         if /I "%%%%A"=="PORT" set "DASH_PORT=%%%%B"
    echo     ^)
    echo ^)
    echo.
    echo echo Starting Rewards Bot Engine ^(Control API^)...
    echo start "Rewards Bot Engine" /D "%%BASE_DIR%%\bot" cmd /k "%%BASE_DIR%%\_run-bot.bat"
    echo.
    echo timeout /t 2 /nobreak ^>nul
    echo.
    echo echo Starting Rewards Cluster Dashboard on http://127.0.0.1:%%DASH_PORT%% ...
    echo start "Rewards Cluster Dashboard" /D "%%BASE_DIR%%\dashboard" cmd /k "%%BASE_DIR%%\_run-dashboard.bat"
    echo.
    echo echo.
    echo echo Cluster started! Open: http://127.0.0.1:%%DASH_PORT%%
    echo timeout /t 2 /nobreak ^>nul
    echo start "" "http://127.0.0.1:%%DASH_PORT%%"
) > "%INSTALL_DIR%\start-cluster.bat"

(
    echo @echo off
    echo title Rewards Bot Engine
    echo node.exe scripts\api\server.js
) > "%INSTALL_DIR%\_run-bot.bat"

(
    echo @echo off
    echo title Rewards Cluster Dashboard
    echo node.exe --env-file-if-exists=.env server.js
) > "%INSTALL_DIR%\_run-dashboard.bat"

(
    echo @echo off
    echo echo Stopping Rewards Cluster Dashboard and Bot Engine...
    echo taskkill /FI "WINDOWTITLE eq Rewards Cluster Dashboard*" /T /F ^>nul 2^>^&1
    echo taskkill /FI "WINDOWTITLE eq Rewards Bot Engine*" /T /F ^>nul 2^>^&1
    echo echo Done.
    echo pause
) > "%INSTALL_DIR%\stop-cluster.bat"

(
    echo @echo off
    echo setlocal EnableExtensions EnableDelayedExpansion
    echo title Update Rewards Cluster Dashboard
    echo set "BASE_DIR=%%~dp0"
    echo if "%%BASE_DIR:~-1%%"=="\" set "BASE_DIR=%%BASE_DIR:~0,-1%%"
    echo set "TMP_DIR=%%BASE_DIR%%\_tmp_update"
    echo set "DASH_DIR=%%BASE_DIR%%\dashboard"
    echo set "ZIP_URL=%DASHBOARD_ZIP_URL%"
    echo.
    echo echo Stopping running cluster services...
    echo taskkill /FI "WINDOWTITLE eq Rewards Cluster Dashboard*" /T /F ^>nul 2^>^&1
    echo taskkill /FI "WINDOWTITLE eq Rewards Bot Engine*" /T /F ^>nul 2^>^&1
    echo.
    echo if exist "%%TMP_DIR%%" rmdir /s /q "%%TMP_DIR%%"
    echo mkdir "%%TMP_DIR%%\extract"
    echo.
    echo echo Downloading latest Cluster Dashboard...
    echo curl.exe -fL --progress-bar "%%ZIP_URL%%" -o "%%TMP_DIR%%\repo.zip"
    echo if errorlevel 1 (
    echo     echo [ERROR] Download failed.
    echo     pause
    echo     exit /b 1
    echo ^)
    echo.
    echo tar.exe -xf "%%TMP_DIR%%\repo.zip" -C "%%TMP_DIR%%\extract" 2^>nul
    echo if errorlevel 1 (
    echo     powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%%TMP_DIR%%\repo.zip' -DestinationPath '%%TMP_DIR%%\extract' -Force"
    echo ^)
    echo.
    echo for /d %%%%D in ^("%%TMP_DIR%%\extract\*"^) do (
    echo     if exist "%%%%~D\rewards-dashboard\server.js" (
    echo         echo Updating dashboard files ^(keeping .env and data\^)...
    echo         robocopy "%%%%~D\rewards-dashboard" "%%DASH_DIR%%" /E /XD data /XF .env ^>nul
    echo     ^)
    echo ^)
    echo.
    echo rmdir /s /q "%%TMP_DIR%%"
    echo echo [OK] Cluster Dashboard updated! Run start-cluster.bat to start.
    echo pause
) > "%INSTALL_DIR%\update-cluster.bat"

REM Clean temporary folder
if exist "%TMP_DIR%" rmdir /s /q "%TMP_DIR%"

echo.
echo ============================================================
echo   INSTALL COMPLETE!
echo ============================================================
echo   Folder : "%INSTALL_DIR%"
echo   Start  : "%INSTALL_DIR%\start-cluster.bat"
echo   Stop   : "%INSTALL_DIR%\stop-cluster.bat"
echo   Update : "%INSTALL_DIR%\update-cluster.bat"
echo.
echo   Next steps:
echo   1. Run start-cluster.bat
echo   2. Open Dashboard in browser and configure accounts / Central URL.
echo ============================================================
echo.
pause
exit /b 0

REM ============================================================
REM SUBROUTINES
REM ============================================================
:check_node_exe
set "NODE_OK="
set "NODE_VER="
set "CANDIDATE=%~1"
if not exist "%CANDIDATE%" exit /b 0
for /f "delims=" %%V in ('"%CANDIDATE%" -v 2^>nul') do set "NODE_VER=%%V"
if not defined NODE_VER exit /b 0
set "VER_NUM=%NODE_VER:v=%"
for /f "tokens=1 delims=." %%M in ("%VER_NUM%") do set "NODE_MAJOR=%%M"
if not defined NODE_MAJOR exit /b 0
if %NODE_MAJOR% GEQ 24 set "NODE_OK=1"
exit /b 0

:extract_zip
set "ZIP_FILE=%~1"
set "DEST_DIR=%~2"
tar.exe -xf "%ZIP_FILE%" -C "%DEST_DIR%" >nul 2>&1
if not errorlevel 1 exit /b 0
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%ZIP_FILE%' -DestinationPath '%DEST_DIR%' -Force"
exit /b %errorlevel%
