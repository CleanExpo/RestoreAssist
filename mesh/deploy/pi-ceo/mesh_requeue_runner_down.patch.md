# Pi-Dev-Ops deploy note (RA-8406 QA)

Apply `runner_down`-specific Linear comment in `app/server/mesh_requeue.py` `_comment()`:

```python
    if code == "runner_down":
        body = (
            f"{machine}: mesh runner stopped polling. back in the queue; "
            f"another node may take this ticket."
        )
    else:
        body = (f"Mesh run failed on {machine} ({code}). The ticket is back in the queue; "
                f"{machine} will not take it again for {FAILED_SKIP_HOURS:g}h.")
```

Also deploy `mesh_reaper.py`, `mesh_run_record.py` (`runner_down` error code), and
`routes/mesh.py` (`release_runner_down` in inline reap) from the implementation commit.