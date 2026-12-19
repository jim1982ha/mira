# The app image plus the check tools, so tools/check.sh doesn't reinstall them each run.
FROM mira:latest
RUN pip install --no-cache-dir -q pytest ruff
