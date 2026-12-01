---
title: "Understanding the Linux Kernel Module Lifecycle"
description: How modules are loaded, referenced, and unloaded at runtime.
date: 2026-07-14
tags: [linux, kernel]
eleventyExcludeFromCollections: true
---

## Introduction

Dynamic modules keep the kernel extensible.

---

The module loader keeps a reference count per loaded module. Unloading a module
that is still referenced is refused, which is why module teardown order
matters in composite drivers.

```c
int refcount_inc(struct module *module) {
  return refcount_inc_not_zero(&module->refcnt);
}
```
