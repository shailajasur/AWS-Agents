@echo off
setlocal

set BASE_DIR=%~dp0
set CDK_DIR=%BASE_DIR%cdk
set LAMBDAS_DIR=%BASE_DIR%lambdas
REM Set your AWS CLI profile here, or pass it as: deploy.bat myprofile
if not "%1"=="" (set PROFILE=%1) else (set PROFILE=default)

echo.
echo ====================================================
echo  AgentCore Evaluations Demo -- Deploy Script
echo ====================================================
echo.

REM ── Step 1: Install Lambda deps (bundled with code) ─────────────────────────
echo === Step 1: Install Lambda dependencies ===

echo [travel_agent] pip install (linux/x86_64 wheels)...
REM Use --platform to get manylinux wheels that run on Lambda (Amazon Linux x86_64).
REM --only-binary=:all: ensures we get pre-built Linux wheels, not Windows binaries.
pip install -r "%LAMBDAS_DIR%\travel_agent\requirements.txt" ^
    --target "%LAMBDAS_DIR%\travel_agent" ^
    --platform manylinux2014_x86_64 ^
    --implementation cp ^
    --python-version 312 ^
    --only-binary=:all: ^
    --upgrade --quiet
if %ERRORLEVEL% neq 0 (
  echo ERROR: pip install failed for travel_agent
  exit /b %ERRORLEVEL%
)

echo [eval_trigger] pip install...
pip install -r "%LAMBDAS_DIR%\eval_trigger\requirements.txt" ^
    --target "%LAMBDAS_DIR%\eval_trigger" ^
    --upgrade --quiet
if %ERRORLEVEL% neq 0 (
  echo ERROR: pip install failed for eval_trigger
  exit /b %ERRORLEVEL%
)
echo.

REM ── Step 2: npm install (CDK deps) ───────────────────────────────────────────
echo === Step 2: npm install (CDK dependencies) ===
cd /d "%CDK_DIR%"
call npm install --silent
if %ERRORLEVEL% neq 0 (
  echo ERROR: npm install failed
  exit /b %ERRORLEVEL%
)
echo.

REM ── Step 3: TypeScript compile check ────────────────────────────────────────
echo === Step 3: TypeScript check ===
call npx tsc --noEmit
if %ERRORLEVEL% neq 0 (
  echo ERROR: TypeScript compilation failed. Fix errors above.
  exit /b %ERRORLEVEL%
)
echo.

REM ── Step 4: CDK synth ────────────────────────────────────────────────────────
echo === Step 4: CDK synth (CloudFormation template) ===
call node_modules\.bin\cdk synth AgentCoreEvalsStack --profile %PROFILE%
if %ERRORLEVEL% neq 0 (
  echo ERROR: CDK synth failed
  exit /b %ERRORLEVEL%
)
echo.

REM ── Step 5: CDK deploy ───────────────────────────────────────────────────────
echo === Step 5: CDK deploy ===
call node_modules\.bin\cdk deploy AgentCoreEvalsStack --require-approval never --profile %PROFILE%
if %ERRORLEVEL% neq 0 (
  echo ERROR: CDK deploy failed
  exit /b %ERRORLEVEL%
)
echo.
echo ====================================================
echo  Done! Check DemoUrl in the Outputs above.
echo  Open that URL in your browser to run the demo.
echo ====================================================
