# systemd artifacts

This directory is reserved for unit templates. Stage 2.1 deliberately does not install or enable services, and no privileged helper process exists yet. Unit files should be added with the helper/server lifecycle implementation, reviewed as project artifacts, and must not be copied to the Raspberry Pi during the current stage.
