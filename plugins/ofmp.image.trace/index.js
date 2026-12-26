(function () {
  'use strict';

  var TRACE_ENGINE = {"workerSource":"'use strict';\n\n// OFMP road centerline worker.\n// Input: RGBA pixels plus a few trace options. Output: a color palette with\n// skeletonized road centerlines per color. Everything here is plain\n// JavaScript so the plugin needs no WebAssembly engine.\n\n(function () {\n  var MAX_TRACE_LINES = 4096;\n  var MAX_TRACE_POINTS = 120000;\n  var MAX_PIXELS = 16 * 1024 * 1024;\n  var DEFAULT_OPTIONS = { maxColors: 12, filterSpeckle: 4, simplify: 0.5 };\n\n  function clamp(value, min, max) {\n    return Math.max(min, Math.min(max, value));\n  }\n\n  function roundTo(value, digits) {\n    var factor = Math.pow(10, digits);\n    return Math.round(value * factor) / factor;\n  }\n\n  function workerError(code, message) {\n    var error = new Error(message || code);\n    error.code = code;\n    return error;\n  }\n\n  function normalizeOptions(input) {\n    var source = input && typeof input === 'object' ? input : {};\n    var maxColors = source.maxColors === undefined ? DEFAULT_OPTIONS.maxColors : source.maxColors;\n    var filterSpeckle = source.filterSpeckle === undefined ? DEFAULT_OPTIONS.filterSpeckle : source.filterSpeckle;\n    var simplify = source.simplify === undefined ? DEFAULT_OPTIONS.simplify : source.simplify;\n    if (typeof maxColors !== 'number' || !Number.isFinite(maxColors) || !Number.isInteger(maxColors) || maxColors < 2 || maxColors > 32) {\n      throw workerError('invalid_options', 'maxColors');\n    }\n    if (typeof filterSpeckle !== 'number' || !Number.isFinite(filterSpeckle) || !Number.isInteger(filterSpeckle) || filterSpeckle < 0 || filterSpeckle > 16) {\n      throw workerError('invalid_options', 'filterSpeckle');\n    }\n    if (typeof simplify !== 'number' || !Number.isFinite(simplify) || simplify < 0 || simplify > 5) {\n      throw workerError('invalid_options', 'simplify');\n    }\n    return { maxColors: maxColors, filterSpeckle: filterSpeckle, simplify: simplify };\n  }\n\n  function byteHex(value) {\n    var n = clamp(Math.round(value), 0, 255);\n    return (n < 16 ? '0' : '') + n.toString(16);\n  }\n\n  function rgbHex(r, g, b) {\n    return '#' + byteHex(r) + byteHex(g) + byteHex(b);\n  }\n\n  function dist2(a, b) {\n    var dr = a.r - b.r;\n    var dg = a.g - b.g;\n    var db = a.b - b.b;\n    return dr * dr + dg * dg + db * db;\n  }\n\n  function toError(value) {\n    if (value instanceof Error) return value;\n    if (value && typeof value === 'object' && typeof value.message === 'string') {\n      var error = new Error(value.message);\n      if (typeof value.code === 'string') error.code = value.code;\n      return error;\n    }\n    return new Error(String(value));\n  }\n\n  function quantize(pixels, width, height, options) {\n    var total = width * height;\n    var counts = new Uint32Array(32768);\n    var sumR = new Float64Array(32768);\n    var sumG = new Float64Array(32768);\n    var sumB = new Float64Array(32768);\n    var opaque = 0;\n    var i;\n    var p;\n    for (i = 0, p = 0; i < total; i += 1, p += 4) {\n      if (pixels[p + 3] < 128) continue;\n      var r = pixels[p];\n      var g = pixels[p + 1];\n      var b = pixels[p + 2];\n      var key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);\n      counts[key] += 1;\n      sumR[key] += r;\n      sumG[key] += g;\n      sumB[key] += b;\n      opaque += 1;\n    }\n    var labels = new Uint16Array(total);\n    labels.fill(65535);\n    if (!opaque) return { palette: [], labels: labels, opaque: 0 };\n\n    var items = [];\n    for (var bucket = 0; bucket < 32768; bucket += 1) {\n      if (!counts[bucket]) continue;\n      var count = counts[bucket];\n      items.push({\n        key: bucket,\n        count: count,\n        r: sumR[bucket] / count,\n        g: sumG[bucket] / count,\n        b: sumB[bucket] / count\n      });\n    }\n    items.sort(function (a, b) {\n      return b.count - a.count || a.key - b.key;\n    });\n\n    var reps;\n    if (items.length <= options.maxColors) {\n      reps = items.map(function (item) {\n        return { r: Math.round(item.r), g: Math.round(item.g), b: Math.round(item.b) };\n      });\n    } else {\n      reps = clusterItems(items, options.maxColors);\n    }\n    reps = dedupeReps(reps);\n    if (!reps.length) {\n      reps = [{ r: Math.round(items[0].r), g: Math.round(items[0].g), b: Math.round(items[0].b) }];\n    }\n\n    var bucketLabels = new Uint8Array(32768);\n    bucketLabels.fill(255);\n    for (var itemIndex = 0; itemIndex < items.length; itemIndex += 1) {\n      var item = items[itemIndex];\n      var best = 0;\n      var bestDistance = Infinity;\n      for (var repIndex = 0; repIndex < reps.length; repIndex += 1) {\n        var distance = dist2(item, reps[repIndex]);\n        if (distance < bestDistance) {\n          bestDistance = distance;\n          best = repIndex;\n        }\n      }\n      bucketLabels[item.key] = best;\n    }\n\n    var areas = new Uint32Array(reps.length);\n    for (i = 0, p = 0; i < total; i += 1, p += 4) {\n      if (pixels[p + 3] < 128) continue;\n      var labelKey = ((pixels[p] >> 3) << 10) | ((pixels[p + 1] >> 3) << 5) | (pixels[p + 2] >> 3);\n      var label = bucketLabels[labelKey];\n      labels[i] = label;\n      areas[label] += 1;\n    }\n\n    var minArea = options.filterSpeckle > 0 ? Math.max(2, options.filterSpeckle * options.filterSpeckle) : 2;\n    var keep = [];\n    for (var c = 0; c < reps.length; c += 1) {\n      if (areas[c] >= minArea) keep.push(c);\n    }\n    if (!keep.length) {\n      var largest = 0;\n      for (c = 1; c < reps.length; c += 1) {\n        if (areas[c] > areas[largest]) largest = c;\n      }\n      keep = [largest];\n    }\n\n    if (keep.length < reps.length) {\n      var keptReps = keep.map(function (index) { return reps[index]; });\n      var keptBuckets = new Uint8Array(32768);\n      keptBuckets.fill(255);\n      for (itemIndex = 0; itemIndex < items.length; itemIndex += 1) {\n        var entry = items[itemIndex];\n        best = 0;\n        bestDistance = Infinity;\n        for (repIndex = 0; repIndex < keptReps.length; repIndex += 1) {\n          distance = dist2(entry, keptReps[repIndex]);\n          if (distance < bestDistance) {\n            bestDistance = distance;\n            best = repIndex;\n          }\n        }\n        keptBuckets[entry.key] = best;\n      }\n      var keptAreas = new Uint32Array(keptReps.length);\n      for (i = 0, p = 0; i < total; i += 1, p += 4) {\n        if (pixels[p + 3] < 128) continue;\n        var keptKey = ((pixels[p] >> 3) << 10) | ((pixels[p + 1] >> 3) << 5) | (pixels[p + 2] >> 3);\n        var keptLabel = keptBuckets[keptKey];\n        labels[i] = keptLabel;\n        keptAreas[keptLabel] += 1;\n      }\n      reps = keptReps;\n      areas = keptAreas;\n    }\n\n    var order = [];\n    for (c = 0; c < reps.length; c += 1) order.push(c);\n    order.sort(function (a, b) {\n      return areas[b] - areas[a] || a - b;\n    });\n    var sortedReps = order.map(function (index) { return reps[index]; });\n    var sortedAreas = order.map(function (index) { return areas[index]; });\n    var remap = new Uint16Array(reps.length);\n    for (var newIndex = 0; newIndex < order.length; newIndex += 1) remap[order[newIndex]] = newIndex;\n    for (i = 0; i < total; i += 1) {\n      if (labels[i] !== 65535) labels[i] = remap[labels[i]];\n    }\n    reps = sortedReps;\n    areas = sortedAreas;\n\n    var border = new Uint32Array(reps.length);\n    var borderTotal = 0;\n    function countBorder(x, y) {\n      var label = labels[y * width + x];\n      if (label === 65535) return;\n      border[label] += 1;\n      borderTotal += 1;\n    }\n    for (var x = 0; x < width; x += 1) {\n      countBorder(x, 0);\n      if (height > 1) countBorder(x, height - 1);\n    }\n    for (var y = 1; y < height - 1; y += 1) {\n      countBorder(0, y);\n      if (width > 1) countBorder(width - 1, y);\n    }\n    var background = -1;\n    if (borderTotal > 0) {\n      var bestBorder = 0;\n      for (c = 1; c < reps.length; c += 1) {\n        if (border[c] > border[bestBorder]) bestBorder = c;\n      }\n      if (border[bestBorder] * 2 >= borderTotal) background = bestBorder;\n    }\n\n    var palette = reps.map(function (rep, index) {\n      return {\n        r: rep.r,\n        g: rep.g,\n        b: rep.b,\n        color: rgbHex(rep.r, rep.g, rep.b),\n        area: areas[index],\n        background: index === background,\n        lines: []\n      };\n    });\n    return { palette: palette, labels: labels, opaque: opaque };\n  }\n\n  function dedupeReps(reps) {\n    var out = [];\n    var seen = Object.create(null);\n    for (var i = 0; i < reps.length; i += 1) {\n      var rep = reps[i];\n      var r = clamp(Math.round(rep.r), 0, 255);\n      var g = clamp(Math.round(rep.g), 0, 255);\n      var b = clamp(Math.round(rep.b), 0, 255);\n      var hex = rgbHex(r, g, b);\n      if (seen[hex]) continue;\n      seen[hex] = true;\n      out.push({ r: r, g: g, b: b });\n    }\n    return out;\n  }\n\n  function clusterItems(items, colorCount) {\n    var k = Math.min(colorCount, items.length);\n    var centers = [];\n    var bestDistances = new Float64Array(items.length);\n    bestDistances.fill(Infinity);\n    centers.push({ r: items[0].r, g: items[0].g, b: items[0].b });\n    while (centers.length < k) {\n      var last = centers[centers.length - 1];\n      var pick = -1;\n      var pickScore = -1;\n      for (var i = 0; i < items.length; i += 1) {\n        var distance = dist2(items[i], last);\n        if (distance < bestDistances[i]) bestDistances[i] = distance;\n        var score = bestDistances[i] * items[i].count;\n        if (score > pickScore) {\n          pickScore = score;\n          pick = i;\n        }\n      }\n      if (pick < 0 || pickScore <= 0) break;\n      centers.push({ r: items[pick].r, g: items[pick].g, b: items[pick].b });\n    }\n    k = centers.length;\n    var assignments = new Int32Array(items.length);\n    var sumsR = new Float64Array(k);\n    var sumsG = new Float64Array(k);\n    var sumsB = new Float64Array(k);\n    var weights = new Float64Array(k);\n    for (var iteration = 0; iteration < 10; iteration += 1) {\n      sumsR.fill(0);\n      sumsG.fill(0);\n      sumsB.fill(0);\n      weights.fill(0);\n      var j;\n      for (j = 0; j < items.length; j += 1) {\n        var item = items[j];\n        var nearest = 0;\n        var nearestDistance = Infinity;\n        for (var c = 0; c < k; c += 1) {\n          var d = dist2(item, centers[c]);\n          if (d < nearestDistance) {\n            nearestDistance = d;\n            nearest = c;\n          }\n        }\n        assignments[j] = nearest;\n        sumsR[nearest] += item.r * item.count;\n        sumsG[nearest] += item.g * item.count;\n        sumsB[nearest] += item.b * item.count;\n        weights[nearest] += item.count;\n      }\n      var moved = false;\n      for (c = 0; c < k; c += 1) {\n        if (weights[c] > 0) {\n          var nr = sumsR[c] / weights[c];\n          var ng = sumsG[c] / weights[c];\n          var nb = sumsB[c] / weights[c];\n          if (Math.abs(nr - centers[c].r) > 1e-6 || Math.abs(ng - centers[c].g) > 1e-6 || Math.abs(nb - centers[c].b) > 1e-6) {\n            moved = true;\n            centers[c] = { r: nr, g: ng, b: nb };\n          }\n        } else {\n          var farthestItem = -1;\n          var farthestScore = -1;\n          for (j = 0; j < items.length; j += 1) {\n            var scored = dist2(items[j], centers[assignments[j]]) * items[j].count;\n            if (scored > farthestScore) {\n              farthestScore = scored;\n              farthestItem = j;\n            }\n          }\n          if (farthestItem >= 0 && farthestScore > 0) {\n            centers[c] = { r: items[farthestItem].r, g: items[farthestItem].g, b: items[farthestItem].b };\n            moved = true;\n          }\n        }\n      }\n      if (!moved) break;\n    }\n    for (j = 0; j < items.length; j += 1) {\n      var nearestFinal = 0;\n      var nearestFinalDistance = Infinity;\n      for (c = 0; c < k; c += 1) {\n        var finalDistance = dist2(items[j], centers[c]);\n        if (finalDistance < nearestFinalDistance) {\n          nearestFinalDistance = finalDistance;\n          nearestFinal = c;\n        }\n      }\n      assignments[j] = nearestFinal;\n    }\n    var bestItem = new Int32Array(k);\n    bestItem.fill(-1);\n    var bestCount = new Float64Array(k);\n    for (j = 0; j < items.length; j += 1) {\n      c = assignments[j];\n      if (items[j].count > bestCount[c]) {\n        bestCount[c] = items[j].count;\n        bestItem[c] = j;\n      }\n    }\n    var reps = [];\n    for (c = 0; c < k; c += 1) {\n      if (bestItem[c] >= 0) {\n        var chosen = items[bestItem[c]];\n        reps.push({ r: chosen.r, g: chosen.g, b: chosen.b });\n      }\n    }\n    return reps.length ? reps : [{ r: items[0].r, g: items[0].g, b: items[0].b }];\n  }\n\n  function filterComponents(mask, bw, bh, minArea) {\n    var total = bw * bh;\n    var stack = new Int32Array(total);\n    for (var p = 0; p < total; p += 1) {\n      if (mask[p] !== 1) continue;\n      var head = 0;\n      var tail = 1;\n      stack[0] = p;\n      mask[p] = 2;\n      while (head < tail) {\n        var current = stack[head];\n        head += 1;\n        var cx = current % bw;\n        var cy = (current / bw) | 0;\n        for (var dy = -1; dy <= 1; dy += 1) {\n          var ny = cy + dy;\n          if (ny < 0 || ny >= bh) continue;\n          for (var dx = -1; dx <= 1; dx += 1) {\n            if (!dx && !dy) continue;\n            var nx = cx + dx;\n            if (nx < 0 || nx >= bw) continue;\n            var next = ny * bw + nx;\n            if (mask[next] !== 1) continue;\n            mask[next] = 2;\n            stack[tail] = next;\n            tail += 1;\n          }\n        }\n      }\n      if (tail < minArea) {\n        for (var k = 0; k < tail; k += 1) mask[stack[k]] = 0;\n      }\n    }\n    for (p = 0; p < total; p += 1) {\n      if (mask[p] === 2) mask[p] = 1;\n    }\n  }\n\n  function isBoundaryPixel(p, mask, bw, bh) {\n    var x = p % bw;\n    var y = (p / bw) | 0;\n    if (x === 0 || x === bw - 1 || y === 0 || y === bh - 1) return true;\n    if (mask[p - bw - 1] === 0 || mask[p - bw] === 0 || mask[p - bw + 1] === 0) return true;\n    if (mask[p - 1] === 0 || mask[p + 1] === 0) return true;\n    if (mask[p + bw - 1] === 0 || mask[p + bw] === 0 || mask[p + bw + 1] === 0) return true;\n    return false;\n  }\n\n  function zhangSuenRemovable(p, mask, bw, bh, sub) {\n    var x = p % bw;\n    var y = (p / bw) | 0;\n    var n = y > 0 ? mask[p - bw] : 0;\n    var s = y < bh - 1 ? mask[p + bw] : 0;\n    var w = x > 0 ? mask[p - 1] : 0;\n    var e = x < bw - 1 ? mask[p + 1] : 0;\n    var nw = x > 0 && y > 0 ? mask[p - bw - 1] : 0;\n    var ne = x < bw - 1 && y > 0 ? mask[p - bw + 1] : 0;\n    var sw = x > 0 && y < bh - 1 ? mask[p + bw - 1] : 0;\n    var se = x < bw - 1 && y < bh - 1 ? mask[p + bw + 1] : 0;\n    var b = n + s + w + e + nw + ne + sw + se;\n    if (b < 2 || b > 6) return false;\n    var transitions = 0;\n    if (n === 0 && ne === 1) transitions += 1;\n    if (ne === 0 && e === 1) transitions += 1;\n    if (e === 0 && se === 1) transitions += 1;\n    if (se === 0 && s === 1) transitions += 1;\n    if (s === 0 && sw === 1) transitions += 1;\n    if (sw === 0 && w === 1) transitions += 1;\n    if (w === 0 && nw === 1) transitions += 1;\n    if (nw === 0 && n === 1) transitions += 1;\n    if (transitions !== 1) return false;\n    if (sub === 0) {\n      return n * e * s === 0 && e * s * w === 0;\n    }\n    return n * e * w === 0 && n * s * w === 0;\n  }\n\n  function thinMask(mask, bw, bh) {\n    var total = bw * bh;\n    var frontier = [];\n    for (var p = 0; p < total; p += 1) {\n      if (mask[p] === 1 && isBoundaryPixel(p, mask, bw, bh)) frontier.push(p);\n    }\n    var marks = new Int32Array(total);\n    var stamp = 0;\n    while (frontier.length) {\n      var removedAny = false;\n      for (var sub = 0; sub < 2; sub += 1) {\n        stamp += 1;\n        var remove = [];\n        for (var fi = 0; fi < frontier.length; fi += 1) {\n          var candidate = frontier[fi];\n          if (mask[candidate] !== 1) continue;\n          if (zhangSuenRemovable(candidate, mask, bw, bh, sub)) remove.push(candidate);\n        }\n        if (!remove.length) continue;\n        removedAny = true;\n        var next = [];\n        var i;\n        for (i = 0; i < remove.length; i += 1) mask[remove[i]] = 0;\n        for (i = 0; i < frontier.length; i += 1) {\n          var remaining = frontier[i];\n          if (mask[remaining] === 1 && marks[remaining] !== stamp) {\n            marks[remaining] = stamp;\n            next.push(remaining);\n          }\n        }\n        for (i = 0; i < remove.length; i += 1) {\n          var removed = remove[i];\n          var rx = removed % bw;\n          var ry = (removed / bw) | 0;\n          for (var dy = -1; dy <= 1; dy += 1) {\n            var ny = ry + dy;\n            if (ny < 0 || ny >= bh) continue;\n            for (var dx = -1; dx <= 1; dx += 1) {\n              if (!dx && !dy) continue;\n              var nx = rx + dx;\n              if (nx < 0 || nx >= bw) continue;\n              var neighbor = ny * bw + nx;\n              if (mask[neighbor] !== 1 || marks[neighbor] === stamp) continue;\n              marks[neighbor] = stamp;\n              next.push(neighbor);\n            }\n          }\n        }\n        frontier = next;\n      }\n      if (!removedAny) break;\n    }\n  }\n\n  function neighborOf(p, dir, mask, bw, bh) {\n    var x = p % bw;\n    var y = (p / bw) | 0;\n    var q;\n    switch (dir) {\n      case 0:\n        if (x >= bw - 1) return -1;\n        q = p + 1;\n        break;\n      case 1:\n        if (x >= bw - 1 || y <= 0) return -1;\n        q = p - bw + 1;\n        break;\n      case 2:\n        if (y <= 0) return -1;\n        q = p - bw;\n        break;\n      case 3:\n        if (x <= 0 || y <= 0) return -1;\n        q = p - bw - 1;\n        break;\n      case 4:\n        if (x <= 0) return -1;\n        q = p - 1;\n        break;\n      case 5:\n        if (x <= 0 || y >= bh - 1) return -1;\n        q = p + bw - 1;\n        break;\n      case 6:\n        if (y >= bh - 1) return -1;\n        q = p + bw;\n        break;\n      default:\n        if (x >= bw - 1 || y >= bh - 1) return -1;\n        q = p + bw + 1;\n        break;\n    }\n    return mask[q] === 1 ? q : -1;\n  }\n\n  function pointSegmentDistance(px, py, ax, ay, bx, by) {\n    var dx = bx - ax;\n    var dy = by - ay;\n    var lengthSq = dx * dx + dy * dy;\n    if (lengthSq < 1e-18) return Math.hypot(px - ax, py - ay);\n    var ratio = clamp(((px - ax) * dx + (py - ay) * dy) / lengthSq, 0, 1);\n    return Math.hypot(px - (ax + ratio * dx), py - (ay + ratio * dy));\n  }\n\n  function rdpOpen(points, epsilon) {\n    var n = points.length;\n    if (n <= 2) return points.slice();\n    var keep = new Uint8Array(n);\n    keep[0] = 1;\n    keep[n - 1] = 1;\n    var stack = [[0, n - 1]];\n    while (stack.length) {\n      var segment = stack.pop();\n      var a = segment[0];\n      var b = segment[1];\n      var ax = points[a].x;\n      var ay = points[a].y;\n      var bx = points[b].x;\n      var by = points[b].y;\n      var maxDistance = -1;\n      var maxIndex = -1;\n      for (var i = a + 1; i < b; i += 1) {\n        var distance = pointSegmentDistance(points[i].x, points[i].y, ax, ay, bx, by);\n        if (distance > maxDistance) {\n          maxDistance = distance;\n          maxIndex = i;\n        }\n      }\n      if (maxDistance > epsilon && maxIndex >= 0) {\n        keep[maxIndex] = 1;\n        stack.push([a, maxIndex]);\n        stack.push([maxIndex, b]);\n      }\n    }\n    var out = [];\n    for (var k = 0; k < n; k += 1) {\n      if (keep[k]) out.push(points[k]);\n    }\n    return out;\n  }\n\n  function polylineLength(points, closed) {\n    var length = 0;\n    for (var i = 1; i < points.length; i += 1) {\n      length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);\n    }\n    if (closed && points.length > 2) {\n      length += Math.hypot(points[0].x - points[points.length - 1].x, points[0].y - points[points.length - 1].y);\n    }\n    return length;\n  }\n\n  function simplifyPolyline(points, epsilon, closed) {\n    if (!Array.isArray(points) || points.length < 2) return points ? points.slice() : [];\n    if (!(epsilon > 0)) return points.slice();\n    if (closed) {\n      if (points.length < 3) return points.slice();\n      var open = points.concat([points[0]]);\n      var simplified = rdpOpen(open, epsilon);\n      if (simplified.length > 1 && simplified[0].x === simplified[simplified.length - 1].x && simplified[0].y === simplified[simplified.length - 1].y) {\n        simplified.pop();\n      }\n      return simplified.length >= 3 ? simplified : points.slice();\n    }\n    return rdpOpen(points, epsilon);\n  }\n\n  function traceSkeleton(mask, bw, bh, minLength, epsilon) {\n    var total = bw * bh;\n    var degree = new Uint8Array(total);\n    var p;\n    var d;\n    for (p = 0; p < total; p += 1) {\n      if (mask[p] !== 1) continue;\n      var count = 0;\n      for (d = 0; d < 8; d += 1) {\n        if (neighborOf(p, d, mask, bw, bh) >= 0) count += 1;\n      }\n      degree[p] = count;\n    }\n    var visited = new Uint8Array(total);\n    var lines = [];\n    function pointOf(index) {\n      return { x: index % bw, y: (index / bw) | 0 };\n    }\n    function markEdge(index, dir) {\n      visited[index] |= 1 << dir;\n      var other = neighborOf(index, dir, mask, bw, bh);\n      if (other >= 0) visited[other] |= 1 << ((dir + 4) & 7);\n    }\n    function addCandidate(path, closed) {\n      if (path.length < 2) return;\n      if (closed && path.length < 3) return;\n      var length = polylineLength(path, closed);\n      if (length < minLength) return;\n      var simplified = simplifyPolyline(path, epsilon, closed);\n      if (closed && simplified.length < 3) simplified = path.slice();\n      if (!closed && simplified.length < 2) return;\n      lines.push({ points: simplified, closed: closed, length: roundTo(length, 2) });\n    }\n    for (var y = 0; y < bh; y += 1) {\n      for (var x = 0; x < bw; x += 1) {\n        p = y * bw + x;\n        if (mask[p] !== 1 || degree[p] === 2 || degree[p] === 0) continue;\n        for (d = 0; d < 8; d += 1) {\n          if (visited[p] & (1 << d)) continue;\n          var q = neighborOf(p, d, mask, bw, bh);\n          if (q < 0) continue;\n          var path = [{ x: x, y: y }];\n          markEdge(p, d);\n          path.push(pointOf(q));\n          var current = q;\n          var guard = 0;\n          while (degree[current] === 2 && guard < total + 4) {\n            guard += 1;\n            var next = -1;\n            var nextDir = -1;\n            for (var nd = 0; nd < 8; nd += 1) {\n              if (visited[current] & (1 << nd)) continue;\n              var nextPoint = neighborOf(current, nd, mask, bw, bh);\n              if (nextPoint >= 0) {\n                next = nextPoint;\n                nextDir = nd;\n                break;\n              }\n            }\n            if (next < 0) break;\n            markEdge(current, nextDir);\n            path.push(pointOf(next));\n            current = next;\n            if (current === p) break;\n          }\n          var closed = false;\n          if (current === p && path.length > 2) {\n            var first = path[0];\n            var last = path[path.length - 1];\n            if (first.x === last.x && first.y === last.y) path.pop();\n            closed = true;\n          }\n          addCandidate(path, closed);\n        }\n      }\n    }\n    for (p = 0; p < total; p += 1) {\n      if (mask[p] !== 1 || degree[p] !== 2) continue;\n      var startDir = -1;\n      for (d = 0; d < 8; d += 1) {\n        if (!(visited[p] & (1 << d)) && neighborOf(p, d, mask, bw, bh) >= 0) {\n          startDir = d;\n          break;\n        }\n      }\n      if (startDir < 0) continue;\n      var loop = [pointOf(p)];\n      var loopCurrent = p;\n      var loopGuard = 0;\n      while (loopGuard < total + 4) {\n        loopGuard += 1;\n        var loopDir = -1;\n        for (var ld = 0; ld < 8; ld += 1) {\n          if (!(visited[loopCurrent] & (1 << ld)) && neighborOf(loopCurrent, ld, mask, bw, bh) >= 0) {\n            loopDir = ld;\n            break;\n          }\n        }\n        if (loopDir < 0) break;\n        var loopNext = neighborOf(loopCurrent, loopDir, mask, bw, bh);\n        markEdge(loopCurrent, loopDir);\n        loopCurrent = loopNext;\n        if (loopCurrent === p) break;\n        loop.push(pointOf(loopCurrent));\n      }\n      if (loopCurrent === p && loop.length >= 3) addCandidate(loop, true);\n    }\n    return lines;\n  }\n\n  function cleanupRadius(options) {\n    if (!(options.filterSpeckle > 0)) return 0;\n    return clamp(Math.floor(options.filterSpeckle / 2), 1, 4);\n  }\n\n  function openMask(mask, bw, bh, radius) {\n    if (!(radius > 0)) return;\n    var total = bw * bh;\n    var original = mask;\n    var eroded = new Uint8Array(total);\n    var x;\n    var y;\n    var dx;\n    var dy;\n    for (y = 0; y < bh; y += 1) {\n      for (x = 0; x < bw; x += 1) {\n        var p = y * bw + x;\n        if (original[p] !== 1) continue;\n        var keep = true;\n        for (dy = -radius; dy <= radius && keep; dy += 1) {\n          var ny = y + dy;\n          if (ny < 0 || ny >= bh) { keep = false; break; }\n          for (dx = -radius; dx <= radius; dx += 1) {\n            var nx = x + dx;\n            if (nx < 0 || nx >= bw || original[ny * bw + nx] !== 1) { keep = false; break; }\n          }\n        }\n        if (keep) eroded[p] = 1;\n      }\n    }\n    var opened = new Uint8Array(total);\n    for (y = 0; y < bh; y += 1) {\n      for (x = 0; x < bw; x += 1) {\n        if (eroded[y * bw + x] !== 1) continue;\n        var y0 = Math.max(0, y - radius);\n        var y1 = Math.min(bh - 1, y + radius);\n        var x0 = Math.max(0, x - radius);\n        var x1 = Math.min(bw - 1, x + radius);\n        for (dy = y0; dy <= y1; dy += 1) {\n          for (dx = x0; dx <= x1; dx += 1) opened[dy * bw + dx] = 1;\n        }\n      }\n    }\n    for (var q = 0; q < total; q += 1) mask[q] = opened[q] && original[q] ? 1 : 0;\n  }\n\n  function endpointDirection(points, atStart, reach) {\n    var count = points.length;\n    if (count < 2) return null;\n    var endpoint = atStart ? points[0] : points[count - 1];\n    var index = atStart ? 1 : count - 2;\n    var step = atStart ? 1 : -1;\n    var previous = endpoint;\n    var travelled = 0;\n    var anchor = endpoint;\n    while (index >= 0 && index < count) {\n      var point = points[index];\n      var distance = Math.hypot(point.x - previous.x, point.y - previous.y);\n      if (distance > 1e-9) {\n        travelled += distance;\n        previous = point;\n        anchor = point;\n        if (travelled >= reach) break;\n      }\n      index += step;\n    }\n    var dx = endpoint.x - anchor.x;\n    var dy = endpoint.y - anchor.y;\n    var length = Math.hypot(dx, dy);\n    if (!(length > 1e-9)) return null;\n    return { x: dx / length, y: dy / length };\n  }\n\n  function appendChain(target, source) {\n    for (var i = 0; i < source.length; i += 1) {\n      var point = source[i];\n      if (target.length) {\n        var last = target[target.length - 1];\n        if (Math.abs(last.x - point.x) < 1e-9 && Math.abs(last.y - point.y) < 1e-9) continue;\n      }\n      target.push({ x: point.x, y: point.y });\n    }\n  }\n\n  function findRoot(parent, index) {\n    var root = index;\n    while (parent[root] !== root) root = parent[root];\n    while (parent[index] !== index) {\n      var next = parent[index];\n      parent[index] = root;\n      index = next;\n    }\n    return root;\n  }\n\n  function lineCoverage(pointsA, closedA, pointsB, closedB, maxDistance) {\n    var total = 0;\n    var covered = 0;\n    var step = Math.max(1, maxDistance / 2);\n    function nearest(x, y) {\n      var best = Infinity;\n      for (var i = 1; i < pointsB.length; i += 1) {\n        var distance = pointSegmentDistance(x, y, pointsB[i - 1].x, pointsB[i - 1].y, pointsB[i].x, pointsB[i].y);\n        if (distance < best) best = distance;\n      }\n      if (closedB && pointsB.length > 2) {\n        var last = pointsB[pointsB.length - 1];\n        var closing = pointSegmentDistance(x, y, last.x, last.y, pointsB[0].x, pointsB[0].y);\n        if (closing < best) best = closing;\n      }\n      return best;\n    }\n    function testSegment(ax, ay, bx, by) {\n      var length = Math.hypot(bx - ax, by - ay);\n      if (!(length > 1e-9)) {\n        total += 1;\n        if (nearest(ax, ay) <= maxDistance) covered += 1;\n        return;\n      }\n      var count = Math.max(1, Math.ceil(length / step));\n      for (var k = 0; k <= count; k += 1) {\n        var ratio = k / count;\n        total += 1;\n        if (nearest(ax + (bx - ax) * ratio, ay + (by - ay) * ratio) <= maxDistance) covered += 1;\n      }\n    }\n    for (var i = 1; i < pointsA.length; i += 1) {\n      testSegment(pointsA[i - 1].x, pointsA[i - 1].y, pointsA[i].x, pointsA[i].y);\n    }\n    if (closedA && pointsA.length > 2) {\n      testSegment(pointsA[pointsA.length - 1].x, pointsA[pointsA.length - 1].y, pointsA[0].x, pointsA[0].y);\n    }\n    return total ? covered / total : 0;\n  }\n\n  function polylineBox(points) {\n    var box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };\n    for (var i = 0; i < points.length; i += 1) {\n      if (points[i].x < box.x0) box.x0 = points[i].x;\n      if (points[i].y < box.y0) box.y0 = points[i].y;\n      if (points[i].x > box.x1) box.x1 = points[i].x;\n      if (points[i].y > box.y1) box.y1 = points[i].y;\n    }\n    return box;\n  }\n\n  function boxesNear(a, b, margin) {\n    return !(a.x1 + margin < b.x0 || b.x1 + margin < a.x0 || a.y1 + margin < b.y0 || b.y1 + margin < a.y0);\n  }\n\n  function dedupeLines(lines, options) {\n    if (lines.length < 2) return lines;\n    var speckle = options.filterSpeckle;\n    if (!(speckle > 0)) return lines;\n    var maxDistance = Math.max(2, speckle * 1.5);\n    var entries = [];\n    for (var i = 0; i < lines.length; i += 1) {\n      entries.push({ line: lines[i], index: i, box: polylineBox(lines[i].points) });\n    }\n    entries.sort(function (left, right) {\n      return right.line.length - left.line.length || left.index - right.index;\n    });\n    var kept = [];\n    var checks = 0;\n    var maxChecks = 120000;\n    for (var e = 0; e < entries.length; e += 1) {\n      var candidate = entries[e];\n      var dropCandidate = false;\n      var dropKept = -1;\n      if (checks < maxChecks) {\n        for (var k = 0; k < kept.length; k += 1) {\n          var other = kept[k];\n          if (!boxesNear(candidate.box, other.box, maxDistance)) continue;\n          checks += 1;\n          if (checks > maxChecks) break;\n          if (other.line.length < candidate.line.length * 0.85) continue;\n          if (lineCoverage(candidate.line.points, candidate.line.closed, other.line.points, other.line.closed, maxDistance) < 0.75) continue;\n          if (!candidate.line.closed && other.line.closed) {\n            var reverse = lineCoverage(other.line.points, other.line.closed, candidate.line.points, candidate.line.closed, maxDistance);\n            if (reverse >= 0.75) {\n              dropKept = k;\n              break;\n            }\n            if (candidate.line.length <= other.line.length * 0.85) {\n              dropCandidate = true;\n              break;\n            }\n            continue;\n          }\n          dropCandidate = true;\n          break;\n        }\n      }\n      if (dropKept >= 0) {\n        kept.splice(dropKept, 1);\n        kept.push(candidate);\n      } else if (!dropCandidate) {\n        kept.push(candidate);\n      }\n    }\n    kept.sort(function (left, right) { return left.index - right.index; });\n    return kept.map(function (entry) { return entry.line; });\n  }\n\n  function consolidateLines(lines, options) {\n    var speckle = options.filterSpeckle;\n    var minLength = speckle > 0 ? Math.max(4, speckle * 2) : 2;\n    var open = [];\n    var merged = [];\n    var li;\n    for (li = 0; li < lines.length; li += 1) {\n      var line = lines[li];\n      if (line.closed) {\n        if (line.length >= minLength) merged.push({ points: line.points, closed: true, length: line.length });\n      } else if (line.points.length >= 2) {\n        open.push(line);\n      }\n    }\n    if (!open.length) return dedupeLines(merged, options);\n    var endpointCount = open.length * 2;\n    var endpointX = new Float64Array(endpointCount);\n    var endpointY = new Float64Array(endpointCount);\n    var directionX = new Float64Array(endpointCount);\n    var directionY = new Float64Array(endpointCount);\n    var validDirection = new Uint8Array(endpointCount);\n    var reach = Math.max(3, speckle);\n    for (li = 0; li < open.length; li += 1) {\n      var points = open[li].points;\n      for (var side = 0; side < 2; side += 1) {\n        var endpointIndex = li * 2 + side;\n        var endpoint = side === 0 ? points[0] : points[points.length - 1];\n        endpointX[endpointIndex] = endpoint.x;\n        endpointY[endpointIndex] = endpoint.y;\n        var direction = endpointDirection(points, side === 0, reach);\n        if (direction) {\n          directionX[endpointIndex] = direction.x;\n          directionY[endpointIndex] = direction.y;\n          validDirection[endpointIndex] = 1;\n        }\n      }\n    }\n    var parent = new Int32Array(endpointCount);\n    var sizes = new Int32Array(endpointCount);\n    var i;\n    for (i = 0; i < endpointCount; i += 1) {\n      parent[i] = i;\n      sizes[i] = 1;\n    }\n    var cellSize = 5;\n    var endpointRadiusSq = 25;\n    var grid = Object.create(null);\n    var cx;\n    var cy;\n    for (i = 0; i < endpointCount; i += 1) {\n      cx = Math.floor(endpointX[i] / cellSize);\n      cy = Math.floor(endpointY[i] / cellSize);\n      var cell = cx + ':' + cy;\n      if (!grid[cell]) grid[cell] = [];\n      grid[cell].push(i);\n    }\n    function endpointDistanceSq(a, b) {\n      var ax = endpointX[a] - endpointX[b];\n      var ay = endpointY[a] - endpointY[b];\n      return ax * ax + ay * ay;\n    }\n    for (i = 0; i < endpointCount; i += 1) {\n      cx = Math.floor(endpointX[i] / cellSize);\n      cy = Math.floor(endpointY[i] / cellSize);\n      for (var oy = -1; oy <= 1; oy += 1) {\n        for (var ox = -1; ox <= 1; ox += 1) {\n          var bucket = grid[(cx + ox) + ':' + (cy + oy)];\n          if (!bucket) continue;\n          for (var bi = 0; bi < bucket.length; bi += 1) {\n            var j = bucket[bi];\n            if (j <= i) continue;\n            if (((i / 2) | 0) === ((j / 2) | 0)) continue;\n            if (endpointDistanceSq(i, j) > endpointRadiusSq) continue;\n            var rootA = findRoot(parent, i);\n            var rootB = findRoot(parent, j);\n            if (rootA === rootB) continue;\n            if (sizes[rootA] < sizes[rootB]) {\n              var swap = rootA;\n              rootA = rootB;\n              rootB = swap;\n            }\n            parent[rootB] = rootA;\n            sizes[rootA] += sizes[rootB];\n          }\n        }\n      }\n    }\n    var junction = new Uint8Array(endpointCount);\n    for (i = 0; i < endpointCount; i += 1) {\n      if (sizes[findRoot(parent, i)] >= 2) junction[i] = 1;\n    }\n    var groups = Object.create(null);\n    for (i = 0; i < endpointCount; i += 1) {\n      var group = String(findRoot(parent, i));\n      if (!groups[group]) groups[group] = [];\n      groups[group].push(i);\n    }\n    var candidates = [];\n    for (var groupName in groups) {\n      if (!Object.prototype.hasOwnProperty.call(groups, groupName)) continue;\n      var members = groups[groupName];\n      if (members.length < 2) continue;\n      for (var ga = 0; ga < members.length; ga += 1) {\n        for (var gb = ga + 1; gb < members.length; gb += 1) {\n          var a = members[ga];\n          var b = members[gb];\n          if (((a / 2) | 0) === ((b / 2) | 0)) continue;\n          if (!validDirection[a] || !validDirection[b]) continue;\n          var dot = directionX[a] * directionX[b] + directionY[a] * directionY[b];\n          if (dot > 0.25) continue;\n          candidates.push({ a: a, b: b, dot: dot, distance: endpointDistanceSq(a, b) });\n        }\n      }\n    }\n    candidates.sort(function (left, right) {\n      return left.dot - right.dot || left.distance - right.distance || left.a - right.a || left.b - right.b;\n    });\n    var partners = [];\n    for (li = 0; li < open.length; li += 1) partners.push([null, null]);\n    var linked = new Uint8Array(endpointCount);\n    for (i = 0; i < candidates.length; i += 1) {\n      var candidate = candidates[i];\n      if (linked[candidate.a] || linked[candidate.b]) continue;\n      linked[candidate.a] = 1;\n      linked[candidate.b] = 1;\n      var lineA = (candidate.a / 2) | 0;\n      var sideA = candidate.a & 1;\n      var lineB = (candidate.b / 2) | 0;\n      var sideB = candidate.b & 1;\n      partners[lineA][sideA] = { line: lineB, side: sideB };\n      partners[lineB][sideB] = { line: lineA, side: sideA };\n    }\n    var visited = new Uint8Array(open.length);\n    function addMerged(target, closed, startJunction, endJunction) {\n      var cleaned = [];\n      appendChain(cleaned, target);\n      if (closed && cleaned.length > 2) {\n        var first = cleaned[0];\n        var last = cleaned[cleaned.length - 1];\n        if (Math.hypot(first.x - last.x, first.y - last.y) <= 5) cleaned.pop();\n      }\n      if (cleaned.length < 2) return;\n      if (closed && cleaned.length < 3) closed = false;\n      var length = polylineLength(cleaned, closed);\n      if (length < minLength) {\n        if (closed || !startJunction || !endJunction || length < Math.max(2, speckle)) return;\n      }\n      var simplified = simplifyPolyline(cleaned, options.simplify, closed);\n      if (closed && simplified.length < 3) simplified = cleaned.slice();\n      if (!closed && simplified.length < 2) return;\n      merged.push({ points: simplified, closed: closed, length: roundTo(length, 2) });\n    }\n    for (li = 0; li < open.length; li += 1) {\n      if (visited[li]) continue;\n      var firstSide;\n      if (!partners[li][0]) firstSide = 0;\n      else if (!partners[li][1]) firstSide = 1;\n      else continue;\n      var chain = [];\n      var currentLine = li;\n      var currentSide = firstSide;\n      var startJunction = !!junction[li * 2 + firstSide];\n      var endJunction = startJunction;\n      while (true) {\n        visited[currentLine] = 1;\n        var oriented = currentSide === 0 ? open[currentLine].points : open[currentLine].points.slice().reverse();\n        appendChain(chain, oriented);\n        var exitSide = 1 - currentSide;\n        endJunction = !!junction[currentLine * 2 + exitSide];\n        var next = partners[currentLine][exitSide];\n        if (!next || visited[next.line]) break;\n        currentLine = next.line;\n        currentSide = next.side;\n      }\n      addMerged(chain, false, startJunction, endJunction);\n    }\n    for (li = 0; li < open.length; li += 1) {\n      if (visited[li]) continue;\n      var loopChain = [];\n      var loopLine = li;\n      var loopSide = 0;\n      while (true) {\n        visited[loopLine] = 1;\n        var loopPoints = loopSide === 0 ? open[loopLine].points : open[loopLine].points.slice().reverse();\n        appendChain(loopChain, loopPoints);\n        var loopExit = 1 - loopSide;\n        var loopNext = partners[loopLine][loopExit];\n        if (!loopNext || visited[loopNext.line]) {\n          var closes = loopNext && loopNext.line === li && loopNext.side === 0;\n          addMerged(loopChain, !!closes, true, true);\n          break;\n        }\n        loopLine = loopNext.line;\n        loopSide = loopNext.side;\n      }\n    }\n    return dedupeLines(merged, options);\n  }\n\n  function traceColor(pixelIndices, start, end, width, height, options, progress) {\n    var count = end - start;\n    if (!count) {\n      if (progress) progress();\n      return { lines: [], area: 0 };\n    }\n    var minX = width;\n    var minY = height;\n    var maxX = -1;\n    var maxY = -1;\n    var i;\n    for (i = start; i < end; i += 1) {\n      var index = pixelIndices[i];\n      var x = index % width;\n      var y = (index / width) | 0;\n      if (x < minX) minX = x;\n      if (x > maxX) maxX = x;\n      if (y < minY) minY = y;\n      if (y > maxY) maxY = y;\n    }\n    var bw = maxX - minX + 1;\n    var bh = maxY - minY + 1;\n    var mask = new Uint8Array(bw * bh);\n    for (i = start; i < end; i += 1) {\n      var pixel = pixelIndices[i];\n      var px = pixel % width;\n      var py = (pixel / width) | 0;\n      mask[(py - minY) * bw + (px - minX)] = 1;\n    }\n    var minArea = options.filterSpeckle > 0 ? options.filterSpeckle * options.filterSpeckle : 1;\n    if (minArea > 1) filterComponents(mask, bw, bh, minArea);\n    var radius = cleanupRadius(options);\n    if (radius > 0) {\n      openMask(mask, bw, bh, radius);\n      if (minArea > 1) filterComponents(mask, bw, bh, minArea);\n    }\n    var cleanArea = 0;\n    for (i = 0; i < mask.length; i += 1) {\n      if (mask[i] === 1) cleanArea += 1;\n    }\n    if (!cleanArea) {\n      if (progress) progress();\n      return { lines: [], area: 0 };\n    }\n    thinMask(mask, bw, bh);\n    var minLength = options.filterSpeckle > 0 ? Math.max(2, options.filterSpeckle) : 2;\n    var localLines = consolidateLines(traceSkeleton(mask, bw, bh, minLength, options.simplify), options);\n    var lines = [];\n    for (var lineIndex = 0; lineIndex < localLines.length; lineIndex += 1) {\n      var line = localLines[lineIndex];\n      var points = new Array(line.points.length);\n      for (var pointIndex = 0; pointIndex < line.points.length; pointIndex += 1) {\n        var point = line.points[pointIndex];\n        points[pointIndex] = {\n          x: roundTo(minX + point.x + 0.5, 3),\n          y: roundTo(minY + point.y + 0.5, 3)\n        };\n      }\n      lines.push({ points: points, closed: line.closed, length: line.length });\n    }\n    if (progress) progress();\n    return { lines: lines, area: cleanArea };\n  }\n\n  function tracePalette(pixels, width, height, options, reportProgress) {\n    var quantized = quantize(pixels, width, height, options);\n    var palette = quantized.palette;\n    var labels = quantized.labels;\n    var k = palette.length;\n    if (!k) return { palette: palette, opaque: 0 };\n    var counts = new Uint32Array(k);\n    var total = width * height;\n    var i;\n    for (i = 0; i < total; i += 1) {\n      var label = labels[i];\n      if (label !== 65535) counts[label] += 1;\n    }\n    var offsets = new Int32Array(k + 1);\n    for (var c = 0; c < k; c += 1) offsets[c + 1] = offsets[c] + counts[c];\n    var indices = new Int32Array(offsets[k]);\n    var cursor = offsets.slice(0, k);\n    for (i = 0; i < total; i += 1) {\n      var pixelLabel = labels[i];\n      if (pixelLabel === 65535) continue;\n      indices[cursor[pixelLabel]] = i;\n      cursor[pixelLabel] += 1;\n    }\n    var totalLines = 0;\n    var totalPoints = 0;\n    for (c = 0; c < k; c += 1) {\n      palette[c].area = counts[c];\n      if (palette[c].background) {\n        palette[c].lines = [];\n        reportProgress('skeleton', 0.2 + 0.78 * ((c + 1) / k));\n        continue;\n      }\n      var traced = traceColor(indices, offsets[c], offsets[c + 1], width, height, options, function () {\n        reportProgress('skeleton', 0.2 + 0.78 * ((c + 1) / k));\n      });\n      palette[c].area = traced.area;\n      palette[c].lines = traced.lines;\n      totalLines += traced.lines.length;\n      for (var li = 0; li < traced.lines.length; li += 1) totalPoints += traced.lines[li].points.length;\n      if (totalLines > MAX_TRACE_LINES || totalPoints > MAX_TRACE_POINTS) {\n        throw workerError('too_complex', 'too_complex');\n      }\n    }\n    var outputPalette = [];\n    var keptOpaque = 0;\n    for (c = 0; c < k; c += 1) {\n      if (palette[c].background || palette[c].lines.length > 0) {\n        outputPalette.push(palette[c]);\n        keptOpaque += palette[c].area;\n      }\n    }\n    return { palette: outputPalette, opaque: keptOpaque };\n  }\n\n  function post(message) {\n    self.postMessage(message);\n  }\n\n  function makeProgress(id, enabled) {\n    if (!enabled) return function () {};\n    var lastPhase = '';\n    var lastFraction = -1;\n    return function (phase, fraction) {\n      if (phase === lastPhase && fraction - lastFraction < 0.02) return;\n      lastPhase = phase;\n      lastFraction = fraction;\n      post({ id: id, type: 'progress', phase: phase, fraction: clamp(fraction, 0, 1) });\n    };\n  }\n\n  function handle(request) {\n    if (!request || typeof request.id !== 'number') return;\n    try {\n      if (request.type !== 'convert-pixels') throw workerError('invalid_request', 'unsupported request');\n      var width = request.width;\n      var height = request.height;\n      var pixels = request.pixels;\n      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width * height > MAX_PIXELS) {\n        throw workerError('invalid_input', 'invalid image size');\n      }\n      if (!pixels || typeof pixels.length !== 'number' || pixels.length < width * height * 4) {\n        throw workerError('invalid_input', 'invalid pixel buffer');\n      }\n      var options = normalizeOptions(request.options);\n      var progress = makeProgress(request.id, request.reportProgress);\n      progress('cluster', 0.02);\n      var result = tracePalette(pixels, width, height, options, progress);\n      post({\n        id: request.id,\n        type: 'success',\n        result: {\n          width: width,\n          height: height,\n          opaque: result.opaque,\n          palette: result.palette\n        }\n      });\n    } catch (error) {\n      var normalized = toError(error);\n      post({\n        id: request.id,\n        type: 'error',\n        code: normalized.code || '',\n        error: normalized.message || String(normalized)\n      });\n    }\n  }\n\n  self.onmessage = function (event) {\n    handle(event && event.data);\n  };\n})();\n"};

  var MAX_PNG_BYTES = 32 * 1024 * 1024;
  var MAX_BATCH_OBJECTS = 512;
  var MAX_BATCH_POINTS = 60000;
  var MAX_LINE_POINTS = 2000;
  var MAX_TRACE_LINES = 4096;
  var MAX_TRACE_POINTS = 120000;
  var MAX_COORD = 1e9;
  var MAX_NAME_LENGTH = 120;
  var MAX_EDGE_CHOICES = [512, 768, 1024, 1536];
  var DEFAULT_OPTIONS = { maxColors: 12, filterSpeckle: 4, simplify: 0.5, maxEdge: 1024 };
  var MAX_AI_ROADS = MAX_BATCH_OBJECTS;
  var MAX_AI_IMAGE_CHARS = 1500000;
  var MAX_AI_REQUEST_BYTES = 1900 * 1024;
  var AI_REQUEST_TIMEOUT_MS = 180000;

  var TEXTS = {
    title: { zh: '道路描摹', en: 'Road Trace' },
    close: { zh: '关闭', en: 'Close' },
    desc: {
      zh: '仅支持 PNG。按颜色把彩色地图中的道路提取为中心线，可在下方把每种颜色映射到一个道路图层；只生成可编辑的道路线对象，不填充建筑、用地或其它面。描摹会去除抗锯齿杂边、描边和细小噪点，把同一道路的碎线合并为一条中心线，背景色不生成道路。',
      en: 'PNG only. Extract road centerlines from a colored map by color, then map each color to a road layer below. Only editable road line objects are created; buildings, land use and other fills are not traced. Tracing removes anti-aliasing fringes, outlines and small speckles, merges broken pieces of the same road into one centerline, and never traces the background color.'
    },
    chooseFile: { zh: '选择 PNG…', en: 'Choose PNG…' },
    noFile: { zh: '尚未选择 PNG 图片。', en: 'No PNG image selected.' },
    fileInfo: { zh: '{name} · {w} × {h} px', en: '{name} · {w} × {h} px' },
    settings: { zh: '描摹参数', en: 'Trace settings' },
    maxColors: { zh: '颜色数量上限', en: 'Max colors' },
    filterSpeckle: { zh: '细节过滤（像素）', en: 'Detail filter (px)' },
    simplify: { zh: '曲线简化', en: 'Curve simplification' },
    maxEdge: { zh: '最大处理边长（px）', en: 'Max processing edge (px)' },
    trace: { zh: '开始描摹', en: 'Trace image' },
    tracing: { zh: '正在描摹…', en: 'Tracing…' },
    progress: { zh: '正在描摹… {percent}%', en: 'Tracing… {percent}%' },
    paletteTitle: { zh: '颜色与道路图层映射', en: 'Colors and road layer mapping' },
    paletteHint: {
      zh: '每种颜色可映射到一个道路图层；勾选的颜色会提取中心线并在应用时绘制。带“背景”标记的颜色默认不勾选。',
      en: 'Map each color to a road layer; checked colors are traced and drawn when applied. Colors marked as background are unchecked by default.'
    },
    draw: { zh: '绘制', en: 'Draw' },
    layerLabel: { zh: '目标道路图层', en: 'Target road layer' },
    noRoadLayer: {
      zh: '当前没有可用的道路线图层。请先显示并解锁一个道路图层，再点击“刷新图层”。',
      en: 'No road line layer is currently available. Show and unlock a road layer, then click "Refresh layers".'
    },
    refreshLayers: { zh: '刷新图层', en: 'Refresh layers' },
    noCategory: { zh: '未选择', en: 'Not selected' },
    backgroundBadge: { zh: '背景', en: 'Background' },
    noLines: { zh: '未提取到中心线', en: 'No centerline' },
    roadCount: { zh: '{n} 条道路', en: '{n} roads' },
    previewHint: { zh: '勾选颜色后在此预览中心线。', en: 'Check colors to preview centerlines here.' },
    placement: { zh: '放置', en: 'Placement' },
    targetWidth: { zh: '目标宽度（地图单位）', en: 'Target width (map units)' },
    originX: { zh: '左上角 X', en: 'Top-left X' },
    originY: { zh: '左上角 Y', en: 'Top-left Y' },
    fitView: { zh: '适配当前视图', en: 'Fit to current view' },
    apply: { zh: '应用到地图', en: 'Apply to map' },
    applying: { zh: '正在应用…', en: 'Applying…' },
    applied: { zh: '已绘制 {n} 个道路对象，可撤销。', en: 'Drawn {n} road objects. You can undo it.' },
    traceReady: { zh: '描摹完成：{colors} 种颜色，{roads} 条道路。', en: 'Trace complete: {colors} colors, {roads} roads.' },
    resultInfo: { zh: '处理尺寸 {w} × {h} px；原图 {ow} × {oh} px。', en: 'Processed size {w} × {h} px; original {ow} × {oh} px.' },
    resultCount: { zh: '{colors} 种颜色，{roads} 条道路。', en: '{colors} colors, {roads} roads.' },
    needFile: { zh: '请先选择 PNG 图片。', en: 'Choose a PNG image first.' },
    notSupported: { zh: '当前地图不支持图像描摹（仅支持本地平面地图）。', en: 'Image tracing is not supported for this map (local planar maps only).' },
    pngOnly: { zh: '仅支持 PNG 图片。', en: 'Only PNG images are supported.' },
    pngSignature: { zh: '文件不是有效的 PNG 图片。', en: 'The file is not a valid PNG image.' },
    pngTooLarge: { zh: 'PNG 文件过大（上限 32 MB）。', en: 'The PNG file is too large (limit 32 MB).' },
    decodeFailed: { zh: '无法解码 PNG 图片。', en: 'Could not decode the PNG image.' },
    invalidMaxColors: { zh: '颜色数量上限必须是 2 到 32 的整数。', en: 'Max colors must be an integer from 2 to 32.' },
    invalidFilter: { zh: '细节过滤必须是 0 到 16 的整数。', en: 'Detail filter must be an integer from 0 to 16.' },
    invalidSimplify: { zh: '曲线简化必须是 0 到 5 的数字。', en: 'Curve simplification must be a number from 0 to 5.' },
    invalidMaxEdge: { zh: '最大处理边长无效。', en: 'Invalid max processing edge.' },
    invalidPlacement: { zh: '请填写有效的目标宽度、X 和 Y。', en: 'Enter a valid target width, X and Y.' },
    noSelection: { zh: '请至少勾选一种已提取中心线并已映射到道路图层的颜色。', en: 'Check at least one color with extracted centerlines and a road layer.' },
    categoryUnavailable: { zh: '颜色 {color} 的目标道路图层不可用：{category}', en: 'The target road layer for color {color} is unavailable: {category}' },
    parseError: { zh: '无法解析描摹结果。', en: 'Could not parse the trace result.' },
    tooComplex: {
      zh: '描摹结果过于复杂，请提高细节过滤或降低最大处理边长后重试。',
      en: 'The trace is too complex. Raise the detail filter or lower the max processing edge and try again.'
    },
    tooManyObjects: {
      zh: '一次最多绘制 {n} 个道路对象；请取消部分颜色或提高细节过滤后重新描摹。',
      en: 'At most {n} road objects can be drawn at once. Uncheck some colors or raise the detail filter and trace again.'
    },
    tooManyPoints: {
      zh: '描摹结果的点数超过一次绘制上限（{n}）。请提高曲线简化后重新描摹。',
      en: 'The trace exceeds the per-apply point limit ({n}). Raise curve simplification and trace again.'
    },
    coordsOutOfRange: { zh: '放置位置超出允许的地图坐标范围。', en: 'The placement is outside the allowed map coordinate range.' },
    workerFailed: { zh: '描摹引擎无法启动。', en: 'The tracing engine could not start.' },
    workerError: { zh: '描摹失败：{message}', en: 'Tracing failed: {message}' },
    cancelled: { zh: '已取消。', en: 'Cancelled.' },
    traceEmpty: {
      zh: '没有找到可绘制的道路中心线。请尝试降低细节过滤、提高颜色数量上限或更换图片。',
      en: 'No drawable road centerlines were found. Try lowering the detail filter, raising the max colors or using another image.'
    },
    namePrefix: { zh: '道路描摹', en: 'Road trace' },
    aiTitle: { zh: 'AI 识别道路', en: 'AI road recognition' },
    aiHint: {
      zh: '使用 AI 对话插件中配置的大模型识别 PNG 中的道路中心线；识别失败时自动回退到本地颜色描摹。',
      en: 'Use the model configured in the AI chat plugin to find road centerlines in the PNG. If recognition fails, tracing falls back to local color tracing automatically.'
    },
    aiPrivacy: {
      zh: '识别时会把压缩后的 PNG 发送到已配置的模型服务。',
      en: 'The compressed PNG is sent to the configured model service for recognition.'
    },
    aiRun: { zh: 'AI 识别道路', en: 'Recognize roads with AI' },
    aiRunning: { zh: '正在 AI 识别道路…', en: 'Recognizing roads with AI…' },
    aiMappingRunning: { zh: 'AI 识别失败，正在推荐道路图层…', en: 'AI recognition failed; recommending road layers…' },
    aiReady: { zh: 'AI 识别完成：{roads} 条道路。', en: 'AI recognition complete: {roads} roads.' },
    aiResultCount: { zh: '{roads} 条道路。', en: '{roads} roads.' },
    aiRoadsTitle: { zh: 'AI 识别的道路', en: 'Roads found by AI' },
    aiRoadsHint: {
      zh: '勾选需要绘制的道路，并为每条道路选择目标道路图层。',
      en: 'Check the roads to draw and choose a road layer for each one.'
    },
    aiRoadDefaultName: { zh: 'AI 道路 {n}', en: 'AI road {n}' },
    roadPointCount: { zh: '{n} 个节点', en: '{n} points' },
    closedRoad: { zh: '闭合', en: 'closed' },
    aiNotConfigured: {
      zh: '尚未配置 AI 服务。请先打开 AI 对话插件，在“设置”中填写 Base URL 和模型。',
      en: 'No AI service is configured. Open the AI chat plugin and fill in the Base URL and model in Settings first.'
    },
    aiUnsupported: {
      zh: '当前版本不支持 AI 识别道路（缺少 AI 配置或 HTTP 接口）。',
      en: 'This version cannot run AI road recognition (missing AI configuration or HTTP bridge).'
    },
    aiConfigInvalid: { zh: 'AI 配置无效：{reason}。', en: 'Invalid AI configuration: {reason}.' },
    aiConfigRead: { zh: '无法读取 AI 配置：{message}', en: 'Could not read the AI configuration: {message}' },
    aiHttpError: { zh: 'AI 服务请求失败：{message}', en: 'AI service request failed: {message}' },
    aiProviderError: { zh: 'AI 服务返回错误：{message}', en: 'The AI service returned an error: {message}' },
    aiInvalidResponse: {
      zh: 'AI 返回的道路数据无法解析，请重试或改用本地描摹。',
      en: 'Could not parse the roads returned by the AI. Try again or use local tracing.'
    },
    aiEmptyResponse: { zh: 'AI 服务返回了空响应。', en: 'The AI service returned an empty response.' },
    aiNoRoads: {
      zh: 'AI 没有识别到道路，请更换图片或改用本地描摹。',
      en: 'The AI found no roads. Try another image or use local tracing.'
    },
    aiTooManyRoads: {
      zh: 'AI 返回的道路数量超过一次绘制上限（{n}）。',
      en: 'The AI returned more roads than the per-apply limit ({n}).'
    },
    aiTooManyPoints: { zh: 'AI 返回的道路节点过多，无法绘制。', en: 'The AI returned too many road points to draw.' },
    aiRequestTooLarge: {
      zh: '发给 AI 的图片数据过大，已取消请求。',
      en: 'The image data sent to the AI is too large; the request was cancelled.'
    },
    aiImageFailed: {
      zh: '无法压缩 PNG 图片以发送给 AI。',
      en: 'Could not prepare the PNG image for the AI.'
    },
    aiMappingInvalid: {
      zh: 'AI 推荐的图层映射无法解析。',
      en: 'Could not parse the layer mapping recommended by the AI.'
    },
    aiFallback: {
      zh: 'AI 识别失败（{reason}），已回退到本地颜色描摹。',
      en: 'AI recognition failed ({reason}). Fell back to local color tracing.'
    },
    aiFallbackMapped: {
      zh: 'AI 识别失败（{reason}），已回退到本地颜色描摹，并由 AI 推荐了图层映射。',
      en: 'AI recognition failed ({reason}). Fell back to local color tracing and let the AI recommend layer mappings.'
    },
    aiFallbackMapFailed: {
      zh: 'AI 识别失败（{reason}），已回退到本地颜色描摹；AI 图层推荐失败（{mapReason}），请在下方手动映射图层。',
      en: 'AI recognition failed ({reason}). Fell back to local color tracing; the AI layer recommendation also failed ({mapReason}). Map the layers manually below.'
    },
    aiFallbackEmpty: {
      zh: 'AI 识别失败（{reason}），本地颜色描摹也未找到道路。请降低细节过滤或更换图片后重试。',
      en: 'AI recognition failed ({reason}) and local color tracing also found no roads. Lower the detail filter or try another image.'
    },
    aiFallbackFailed: {
      zh: 'AI 识别失败（{reason}），本地颜色描摹也失败：{local}',
      en: 'AI recognition failed ({reason}) and local color tracing failed too: {local}'
    },
    roadLayerUnavailable: { zh: '道路“{road}”没有目标道路图层。', en: 'The road "{road}" has no target road layer.' },
    noAiSelection: {
      zh: '请至少勾选一条道路并选择目标道路图层。',
      en: 'Check at least one road and choose a target road layer.'
    }
  };

  function traceError(code, message, extra) {
    var error = new Error(message || code);
    error.code = code;
    if (extra) {
      for (var key in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, key)) error[key] = extra[key];
      }
    }
    return error;
  }

  function format(template, params) {
    return String(template).replace(/\{(\w+)\}/g, function (match, key) {
      if (params && Object.prototype.hasOwnProperty.call(params, key)) return String(params[key]);
      return match;
    });
  }

  function currentLocale() {
    try {
      if (typeof ofmp !== 'undefined' && ofmp && typeof ofmp.locale === 'function' && ofmp.locale() === 'en') return 'en';
    } catch (error) {
      return 'zh';
    }
    return 'zh';
  }

  function t(key, params) {
    var entry = TEXTS[key] || { zh: key, en: key };
    var text = entry[currentLocale()] || entry.zh || key;
    return format(text, params);
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function roundTo(value, digits) {
    var factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
  }

  function hasPngSignature(input) {
    var bytes;
    try {
      if (input instanceof Uint8Array) bytes = input;
      else if (input && typeof input.byteLength === 'number') bytes = new Uint8Array(input);
      else return false;
    } catch (error) {
      return false;
    }
    if (!bytes || bytes.length < 8) return false;
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }

  function normalizeTraceOptions(input) {
    var source = input && typeof input === 'object' ? input : {};
    var maxColors = source.maxColors === undefined ? DEFAULT_OPTIONS.maxColors : source.maxColors;
    var filterSpeckle = source.filterSpeckle === undefined ? DEFAULT_OPTIONS.filterSpeckle : source.filterSpeckle;
    var simplify = source.simplify === undefined ? DEFAULT_OPTIONS.simplify : source.simplify;
    var maxEdge = source.maxEdge === undefined ? DEFAULT_OPTIONS.maxEdge : source.maxEdge;
    if (typeof maxColors !== 'number' || !Number.isFinite(maxColors) || !Number.isInteger(maxColors) || maxColors < 2 || maxColors > 32) {
      throw traceError('invalid_max_colors');
    }
    if (typeof filterSpeckle !== 'number' || !Number.isFinite(filterSpeckle) || !Number.isInteger(filterSpeckle) || filterSpeckle < 0 || filterSpeckle > 16) {
      throw traceError('invalid_filter');
    }
    if (typeof simplify !== 'number' || !Number.isFinite(simplify) || simplify < 0 || simplify > 5) {
      throw traceError('invalid_simplify');
    }
    if (typeof maxEdge !== 'number' || MAX_EDGE_CHOICES.indexOf(maxEdge) === -1) {
      throw traceError('invalid_max_edge');
    }
    return { maxColors: maxColors, filterSpeckle: filterSpeckle, simplify: simplify, maxEdge: maxEdge };
  }

  function buildEngineOptions(options) {
    var normalized = normalizeTraceOptions(options);
    return { maxColors: normalized.maxColors, filterSpeckle: normalized.filterSpeckle, simplify: normalized.simplify };
  }

  function cleanLine(points, closed) {
    var out = [];
    if (!Array.isArray(points)) return out;
    for (var i = 0; i < points.length; i += 1) {
      var point = points[i];
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
      var x = Number(point.x);
      var y = Number(point.y);
      var last = out[out.length - 1];
      if (last && Math.abs(last.x - x) < 1e-9 && Math.abs(last.y - y) < 1e-9) continue;
      out.push({ x: x, y: y });
    }
    if (closed && out.length > 1) {
      var first = out[0];
      var end = out[out.length - 1];
      if (Math.abs(first.x - end.x) < 1e-9 && Math.abs(first.y - end.y) < 1e-9) out.pop();
    }
    return out;
  }

  function polylineLength(points, closed) {
    var length = 0;
    for (var i = 1; i < points.length; i += 1) {
      length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    }
    if (closed && points.length > 2) {
      length += Math.hypot(points[0].x - points[points.length - 1].x, points[0].y - points[points.length - 1].y);
    }
    return length;
  }

  function pointSegmentDistance(px, py, ax, ay, bx, by) {
    var dx = bx - ax;
    var dy = by - ay;
    var lengthSq = dx * dx + dy * dy;
    if (lengthSq < 1e-18) return Math.hypot(px - ax, py - ay);
    var ratio = clamp(((px - ax) * dx + (py - ay) * dy) / lengthSq, 0, 1);
    return Math.hypot(px - (ax + ratio * dx), py - (ay + ratio * dy));
  }

  function rdpOpen(points, epsilon) {
    var count = points.length;
    if (count <= 2) return points.slice();
    var keep = new Uint8Array(count);
    keep[0] = 1;
    keep[count - 1] = 1;
    var stack = [[0, count - 1]];
    while (stack.length) {
      var segment = stack.pop();
      var a = segment[0];
      var b = segment[1];
      var ax = points[a].x;
      var ay = points[a].y;
      var bx = points[b].x;
      var by = points[b].y;
      var maxDistance = -1;
      var maxIndex = -1;
      for (var i = a + 1; i < b; i += 1) {
        var distance = pointSegmentDistance(points[i].x, points[i].y, ax, ay, bx, by);
        if (distance > maxDistance) {
          maxDistance = distance;
          maxIndex = i;
        }
      }
      if (maxDistance > epsilon && maxIndex >= 0) {
        keep[maxIndex] = 1;
        stack.push([a, maxIndex]);
        stack.push([maxIndex, b]);
      }
    }
    var out = [];
    for (var k = 0; k < count; k += 1) {
      if (keep[k]) out.push(points[k]);
    }
    return out;
  }

  function simplifyPolyline(points, epsilon, closed) {
    if (!Array.isArray(points) || points.length < 2) return Array.isArray(points) ? points.slice() : [];
    if (!(epsilon > 0)) return points.slice();
    if (closed) {
      if (points.length < 3) return points.slice();
      var open = points.concat([points[0]]);
      var simplified = rdpOpen(open, epsilon);
      if (simplified.length > 1) {
        var first = simplified[0];
        var last = simplified[simplified.length - 1];
        if (first.x === last.x && first.y === last.y) simplified.pop();
      }
      return simplified.length >= 3 ? simplified : points.slice();
    }
    return rdpOpen(points, epsilon);
  }

  function fitPolylineToBudget(points, closed, maxPoints) {
    var cleaned = cleanLine(points, closed);
    if (closed && cleaned.length < 3) closed = false;
    if (cleaned.length < 2) return null;
    if (cleaned.length <= maxPoints) return cleaned;
    var epsilon = 0.5;
    for (var attempt = 0; attempt < 20; attempt += 1) {
      var simplified = simplifyPolyline(cleaned, epsilon, closed);
      if (simplified.length <= maxPoints) return simplified;
      epsilon *= 2;
    }
    return null;
  }

  function parseTraceResult(result) {
    if (!result || typeof result !== 'object') throw traceError('parse_error');
    var width = result.width;
    var height = result.height;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > 65536 || height > 65536) {
      throw traceError('parse_error');
    }
    if (!Array.isArray(result.palette)) throw traceError('parse_error');
    if (result.palette.length > 64) throw traceError('too_complex');
    var palette = [];
    var totalLines = 0;
    var totalPoints = 0;
    for (var i = 0; i < result.palette.length; i += 1) {
      var rawEntry = result.palette[i];
      if (!rawEntry || typeof rawEntry !== 'object') throw traceError('parse_error');
      if (typeof rawEntry.color !== 'string' || !/^#[0-9a-f]{6}$/.test(rawEntry.color)) throw traceError('parse_error');
      var lines = [];
      var rawLines = Array.isArray(rawEntry.lines) ? rawEntry.lines : [];
      for (var j = 0; j < rawLines.length; j += 1) {
        var rawLine = rawLines[j];
        if (!rawLine || !Array.isArray(rawLine.points)) continue;
        var closed = !!rawLine.closed;
        var points = cleanLine(rawLine.points, closed);
        if (points.length < 2) continue;
        if (closed && points.length < 3) closed = false;
        totalLines += 1;
        totalPoints += points.length;
        if (totalLines > MAX_TRACE_LINES || totalPoints > MAX_TRACE_POINTS) throw traceError('too_complex');
        lines.push({ points: points, closed: closed });
      }
      palette.push({
        color: rawEntry.color,
        area: typeof rawEntry.area === 'number' && Number.isFinite(rawEntry.area) && rawEntry.area >= 0 ? rawEntry.area : 0,
        background: !!rawEntry.background,
        lines: lines
      });
    }
    return {
      width: width,
      height: height,
      opaque: typeof result.opaque === 'number' && Number.isFinite(result.opaque) ? result.opaque : 0,
      palette: palette,
      totalLines: totalLines,
      totalPoints: totalPoints
    };
  }
  function fitPlacement(imageWidth, imageHeight, viewport, extent, marginRatio) {
    if (!(imageWidth > 0) || !(imageHeight > 0)) throw traceError('invalid_placement');
    var frame = null;
    if (viewport && Number.isFinite(viewport.x) && Number.isFinite(viewport.y) && viewport.w > 0 && viewport.h > 0) {
      frame = { x: viewport.x, y: viewport.y, w: viewport.w, h: viewport.h };
    } else if (extent && extent.width > 0 && extent.height > 0) {
      frame = { x: 0, y: 0, w: extent.width, h: extent.height };
    }
    if (!frame) return { x: 0, y: 0, width: imageWidth, height: imageHeight };
    var margin = typeof marginRatio === 'number' && Number.isFinite(marginRatio) ? clamp(marginRatio, 0, 0.4) : 0.08;
    var availableWidth = frame.w * (1 - margin * 2);
    var availableHeight = frame.h * (1 - margin * 2);
    var scale = Math.min(availableWidth / imageWidth, availableHeight / imageHeight);
    if (!(scale > 0)) scale = 1;
    var width = imageWidth * scale;
    var height = imageHeight * scale;
    return {
      x: frame.x + (frame.w - width) / 2,
      y: frame.y + (frame.h - height) / 2,
      width: width,
      height: height
    };
  }

  function transformPoint(point, placement, scale) {
    var x = placement.x + point.x * scale;
    var y = placement.y + point.y * scale;
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > MAX_COORD || Math.abs(y) > MAX_COORD) {
      throw traceError('out_of_range');
    }
    return { x: roundTo(x, 4), y: roundTo(y, 4) };
  }

  function transformPolyline(points, placement, scale, closed) {
    var out = new Array(points.length + (closed ? 1 : 0));
    for (var i = 0; i < points.length; i += 1) out[i] = transformPoint(points[i], placement, scale);
    if (closed && out.length > 0) out[out.length - 1] = { x: out[0].x, y: out[0].y };
    return out;
  }

  function buildTraceName(prefix, color, index) {
    var text = (typeof prefix === 'string' && prefix.trim() ? prefix.trim() : 'Road trace') + ' ' + color + ' #' + (index + 1);
    return text.length > MAX_NAME_LENGTH ? text.slice(0, MAX_NAME_LENGTH) : text;
  }

  function buildTraceFeatures(palette, assignments, placement, imageWidth, imageHeight, namePrefix) {
    if (!Array.isArray(palette)) throw traceError('parse_error');
    if (!Array.isArray(assignments)) throw traceError('no_selection');
    if (!placement || !Number.isFinite(placement.x) || !Number.isFinite(placement.y) || !(placement.width > 0)) {
      throw traceError('invalid_placement');
    }
    if (!(imageWidth > 0) || !(imageHeight > 0)) throw traceError('invalid_placement');
    var assignmentMap = new Map();
    for (var a = 0; a < assignments.length; a += 1) {
      var assignment = assignments[a];
      if (assignment && typeof assignment.color === 'string') assignmentMap.set(assignment.color, assignment);
    }
    var scale = placement.width / imageWidth;
    var features = [];
    var totalPoints = 0;
    var selectedColors = 0;
    for (var entryIndex = 0; entryIndex < palette.length; entryIndex += 1) {
      var entry = palette[entryIndex];
      var choice = assignmentMap.get(entry.color);
      if (!choice || !choice.include) continue;
      selectedColors += 1;
      if (typeof choice.category !== 'string' || !choice.category) {
        throw traceError('category_unavailable', null, { color: entry.color, category: '' });
      }
      var entryLines = Array.isArray(entry.lines) ? entry.lines : [];
      for (var lineIndex = 0; lineIndex < entryLines.length; lineIndex += 1) {
        if (features.length >= MAX_BATCH_OBJECTS) {
          throw traceError('too_many_objects', null, { limit: MAX_BATCH_OBJECTS });
        }
        var line = entryLines[lineIndex];
        var closed = !!(line && line.closed);
        var cleaned = cleanLine(line && line.points, closed);
        if (closed && cleaned.length < 3) closed = false;
        var pointBudget = MAX_LINE_POINTS - (closed && cleaned.length > 1 ? 1 : 0);
        var fitted = fitPolylineToBudget(cleaned, closed, pointBudget);
        if (!fitted) throw traceError('too_many_points', null, { limit: MAX_LINE_POINTS, color: entry.color });
        var points = transformPolyline(fitted, placement, scale, closed);
        if (points.length > MAX_LINE_POINTS) throw traceError('too_many_points', null, { limit: MAX_LINE_POINTS, color: entry.color });
        totalPoints += points.length;
        if (totalPoints > MAX_BATCH_POINTS) throw traceError('too_many_points', null, { limit: MAX_BATCH_POINTS, color: entry.color });
        features.push({
          category: choice.category,
          name: buildTraceName(namePrefix, entry.color, lineIndex),
          points: points
        });
      }
    }
    if (!selectedColors || !features.length) throw traceError('no_selection');
    return { features: features, points: totalPoints };
  }

  var AI_CONFIG_REASONS = {
    baseUrlRequired: { zh: '缺少 Base URL', en: 'base URL is required' },
    baseUrlTooLong: { zh: 'Base URL 过长', en: 'base URL is too long' },
    baseUrlInvalid: { zh: 'Base URL 无效', en: 'base URL is invalid' },
    baseUrlProtocol: { zh: 'Base URL 必须使用 http 或 https', en: 'base URL must use http or https' },
    baseUrlCredentials: { zh: 'Base URL 不能包含用户名或密码', en: 'base URL must not include credentials' },
    baseUrlQuery: { zh: 'Base URL 不能包含查询参数或片段', en: 'base URL must not include a query or fragment' },
    modelRequired: { zh: '缺少模型名', en: 'model name is required' },
    modelTooLong: { zh: '模型名过长', en: 'model name is too long' },
    apiKeyTooLong: { zh: 'API Key 过长', en: 'API key is too long' }
  };

  function aiConfigReason(reason) {
    var entry = AI_CONFIG_REASONS[reason] || { zh: '配置格式无效', en: 'the configuration is invalid' };
    return entry[currentLocale()] || entry.zh;
  }

  function normalizeAiConfig(value) {
    var source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {
      baseUrl: typeof source.baseUrl === 'string' ? source.baseUrl.trim().replace(/\/+$/, '') : '',
      model: typeof source.model === 'string' ? source.model.trim() : '',
      apiKey: typeof source.apiKey === 'string' ? source.apiKey.trim() : ''
    };
  }

  function validateAiConfig(value) {
    var config = normalizeAiConfig(value);
    if (!config.baseUrl) throw traceError('ai_config_invalid', null, { reason: 'baseUrlRequired' });
    if (config.baseUrl.length > 2048) throw traceError('ai_config_invalid', null, { reason: 'baseUrlTooLong' });
    var url;
    try {
      url = new URL(config.baseUrl);
    } catch (error) {
      throw traceError('ai_config_invalid', null, { reason: 'baseUrlInvalid' });
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw traceError('ai_config_invalid', null, { reason: 'baseUrlProtocol' });
    }
    if (url.username || url.password) throw traceError('ai_config_invalid', null, { reason: 'baseUrlCredentials' });
    if (url.search || url.hash) throw traceError('ai_config_invalid', null, { reason: 'baseUrlQuery' });
    if (!config.model) throw traceError('ai_config_invalid', null, { reason: 'modelRequired' });
    if (config.model.length > 200) throw traceError('ai_config_invalid', null, { reason: 'modelTooLong' });
    if (config.apiKey.length > 4096) throw traceError('ai_config_invalid', null, { reason: 'apiKeyTooLong' });
    return config;
  }

  function resolveAiEndpoint(baseUrl) {
    var normalized = normalizeAiConfig({ baseUrl: baseUrl }).baseUrl;
    if (!normalized) throw traceError('ai_config_invalid', null, { reason: 'baseUrlRequired' });
    var url;
    try {
      url = new URL(normalized);
    } catch (error) {
      throw traceError('ai_config_invalid', null, { reason: 'baseUrlInvalid' });
    }
    var pathname = url.pathname.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(pathname)) {
      // Already a complete endpoint.
    } else if (/\/v1$/i.test(pathname)) {
      pathname += '/chat/completions';
    } else if (!pathname) {
      pathname = '/v1/chat/completions';
    } else {
      pathname += '/chat/completions';
    }
    return url.origin + pathname;
  }

  function redactSecret(text, secret) {
    var value = text == null ? '' : String(text);
    if (typeof secret === 'string' && secret.trim().length >= 4 && value.indexOf(secret) !== -1) {
      value = value.split(secret).join('***');
    }
    return value.replace(/Bearer\s+[A-Za-z0-9._~+\/=-]{4,}/gi, 'Bearer ***');
  }

  function providerErrorMessage(result, apiKey) {
    var detail = '';
    var body = result && typeof result.body === 'string' ? result.body : '';
    if (body) {
      try {
        var data = JSON.parse(body);
        if (data && typeof data === 'object') {
          if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string') detail = data.error.message;
          else if (typeof data.error === 'string') detail = data.error;
          else if (typeof data.message === 'string') detail = data.message;
          else if (typeof data.detail === 'string') detail = data.detail;
        }
      } catch (error) {
        // Use the raw error body below.
      }
      if (!detail) detail = body;
    }
    detail = String(detail || '').replace(/\s+/g, ' ').trim();
    if (detail.length > 500) detail = detail.slice(0, 500) + '…';
    var status = 'HTTP ' + (result && Number.isFinite(result.status) ? result.status : 0);
    if (result && typeof result.statusText === 'string' && result.statusText) status += ' ' + result.statusText;
    var message = detail ? status + ': ' + detail : status;
    return redactSecret(message, apiKey);
  }

  function extractModelContent(result, apiKey) {
    if (!result || typeof result !== 'object') throw traceError('ai_invalid_response');
    if (!result.ok) throw traceError('ai_http', providerErrorMessage(result, apiKey));
    var data = result.body;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch (error) {
        throw traceError('ai_invalid_response');
      }
    }
    if (!data || typeof data !== 'object') throw traceError('ai_invalid_response');
    if (data.error) {
      var detail = typeof data.error === 'string' ? data.error : (data.error && typeof data.error.message === 'string' ? data.error.message : '');
      if (detail) throw traceError('ai_provider', redactSecret(String(detail).slice(0, 500), apiKey));
    }
    var choice = Array.isArray(data.choices) ? data.choices[0] : null;
    var content = choice && choice.message ? choice.message.content : (choice ? choice.text : undefined);
    if (Array.isArray(content)) {
      content = content.map(function (part) {
        if (typeof part === 'string') return part;
        return part && typeof part.text === 'string' ? part.text : '';
      }).join('');
    }
    if (typeof content !== 'string' || !content.trim()) throw traceError('ai_empty_response');
    return content;
  }

  function parseModelJson(text) {
    var cleaned = String(text == null ? '' : text).replace(/^\uFEFF/, '').trim();
    var fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
    if (fenced) cleaned = fenced[1].trim();
    try {
      return JSON.parse(cleaned);
    } catch (error) {
      // Fall through to extracting a JSON object or array from surrounding text.
    }
    var objectStart = cleaned.indexOf('{');
    var objectEnd = cleaned.lastIndexOf('}');
    if (objectStart >= 0 && objectEnd > objectStart) {
      try {
        return JSON.parse(cleaned.slice(objectStart, objectEnd + 1));
      } catch (error) {
        // Try an array below.
      }
    }
    var arrayStart = cleaned.indexOf('[');
    var arrayEnd = cleaned.lastIndexOf(']');
    if (arrayStart >= 0 && arrayEnd > arrayStart) {
      try {
        return JSON.parse(cleaned.slice(arrayStart, arrayEnd + 1));
      } catch (error) {
        // Invalid JSON.
      }
    }
    throw traceError('ai_invalid_response');
  }

  function toFiniteNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' && value.trim() !== '') {
      var number = Number(value);
      return Number.isFinite(number) ? number : null;
    }
    return null;
  }

  function readPair(raw) {
    var x;
    var y;
    if (Array.isArray(raw)) {
      x = toFiniteNumber(raw[0]);
      y = toFiniteNumber(raw[1]);
    } else if (raw && typeof raw === 'object') {
      x = toFiniteNumber(raw.x);
      y = toFiniteNumber(raw.y);
    }
    if (x === null || y === null) return null;
    return { x: x, y: y };
  }

  function parseVisionResponse(result, width, height, apiKey) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw traceError('parse_error');
    var content = extractModelContent(result, apiKey);
    var data = parseModelJson(content);
    var rawRoads = Array.isArray(data) ? data : (data && Array.isArray(data.roads) ? data.roads : null);
    if (!rawRoads) throw traceError('ai_invalid_response');
    if (!rawRoads.length) throw traceError('ai_no_roads');
    if (rawRoads.length > MAX_AI_ROADS) throw traceError('ai_too_many_roads', null, { limit: MAX_AI_ROADS });
    var entries = [];
    var maxAbs = 0;
    var rawPointCount = 0;
    for (var i = 0; i < rawRoads.length; i += 1) {
      var raw = rawRoads[i];
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.points)) continue;
      var pairs = [];
      for (var j = 0; j < raw.points.length; j += 1) {
        var pair = readPair(raw.points[j]);
        if (!pair) continue;
        rawPointCount += 1;
        if (rawPointCount > MAX_TRACE_POINTS) throw traceError('ai_too_many_points');
        maxAbs = Math.max(maxAbs, Math.abs(pair.x), Math.abs(pair.y));
        pairs.push(pair);
      }
      if (pairs.length) entries.push({ raw: raw, pairs: pairs });
    }
    if (!entries.length) throw traceError('ai_no_roads');
    var mode = maxAbs <= 1.0000001 ? 'unit' : (maxAbs <= 1000.0001 ? '1000' : 'pixel');
    var scaleX = mode === 'unit' ? width : (mode === '1000' ? width / 1000 : 1);
    var scaleY = mode === 'unit' ? height : (mode === '1000' ? height / 1000 : 1);
    var roads = [];
    var totalPoints = 0;
    for (var k = 0; k < entries.length; k += 1) {
      var entry = entries[k];
      var points = [];
      for (var p = 0; p < entry.pairs.length; p += 1) {
        var source = entry.pairs[p];
        if (mode === 'pixel' && (source.x < -0.5 || source.x > width + 0.5 || source.y < -0.5 || source.y > height + 0.5)) {
          throw traceError('ai_invalid_response');
        }
        var x = mode === 'pixel' ? clamp(source.x, 0, width) : clamp(source.x * scaleX, 0, width);
        var y = mode === 'pixel' ? clamp(source.y, 0, height) : clamp(source.y * scaleY, 0, height);
        points.push({ x: x, y: y });
      }
      var closed = !!entry.raw.closed;
      var cleaned = cleanLine(points, closed);
      if (closed && cleaned.length < 3) closed = false;
      if (cleaned.length < 2) continue;
      totalPoints += cleaned.length;
      if (totalPoints > MAX_TRACE_POINTS) throw traceError('ai_too_many_points');
      var layer = typeof entry.raw.layer === 'string' ? entry.raw.layer.trim() : '';
      var name = typeof entry.raw.name === 'string' ? entry.raw.name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH) : '';
      roads.push({ name: name, layer: layer, closed: closed, points: cleaned });
    }
    if (!roads.length) throw traceError('ai_no_roads');
    return { roads: roads, totalPoints: totalPoints, coordinateMode: mode };
  }

  function matchRoadCategory(layer, categories) {
    if (typeof layer !== 'string' || !Array.isArray(categories)) return '';
    var want = layer.trim().toLowerCase();
    if (!want) return '';
    var i;
    for (i = 0; i < categories.length; i += 1) {
      if (categories[i] && categories[i].id === layer.trim()) return categories[i].id;
    }
    for (i = 0; i < categories.length; i += 1) {
      var category = categories[i];
      if (!category) continue;
      if (typeof category.id === 'string' && category.id.toLowerCase() === want) return category.id;
      if (typeof category.name === 'string' && category.name.trim().toLowerCase() === want) return category.id;
    }
    return '';
  }

  function buildAiTraceName(prefix, name, index) {
    var base = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
    if (!base) {
      var fallback = typeof prefix === 'string' && prefix.trim() ? prefix.trim() : 'AI Road';
      base = fallback + ' #' + (index + 1);
    }
    return base.length > MAX_NAME_LENGTH ? base.slice(0, MAX_NAME_LENGTH) : base;
  }

  function buildAiTraceFeatures(roads, placement, imageWidth, imageHeight, namePrefix) {
    if (!Array.isArray(roads)) throw traceError('parse_error');
    if (!placement || !Number.isFinite(placement.x) || !Number.isFinite(placement.y) || !(placement.width > 0)) {
      throw traceError('invalid_placement');
    }
    if (!(imageWidth > 0) || !(imageHeight > 0)) throw traceError('invalid_placement');
    var scale = placement.width / imageWidth;
    var features = [];
    var totalPoints = 0;
    var selected = 0;
    for (var i = 0; i < roads.length; i += 1) {
      var road = roads[i];
      if (!road || !road.include) continue;
      selected += 1;
      if (typeof road.category !== 'string' || !road.category) {
        throw traceError('road_layer_unavailable', null, { road: road.name || '' });
      }
      if (features.length >= MAX_BATCH_OBJECTS) {
        throw traceError('too_many_objects', null, { limit: MAX_BATCH_OBJECTS });
      }
      var closed = !!road.closed;
      var cleaned = cleanLine(road.points, closed);
      if (closed && cleaned.length < 3) closed = false;
      var pointBudget = MAX_LINE_POINTS - (closed && cleaned.length > 1 ? 1 : 0);
      var fitted = fitPolylineToBudget(cleaned, closed, pointBudget);
      if (!fitted) throw traceError('too_many_points', null, { limit: MAX_LINE_POINTS });
      var points = transformPolyline(fitted, placement, scale, closed);
      if (points.length > MAX_LINE_POINTS) throw traceError('too_many_points', null, { limit: MAX_LINE_POINTS });
      totalPoints += points.length;
      if (totalPoints > MAX_BATCH_POINTS) throw traceError('too_many_points', null, { limit: MAX_BATCH_POINTS });
      features.push({
        category: road.category,
        name: buildAiTraceName(namePrefix, road.name, i),
        points: points
      });
    }
    if (!selected || !features.length) throw traceError('no_ai_selection');
    return { features: features, points: totalPoints };
  }

  function parseMappingResponse(result, palette, categories, apiKey) {
    if (!Array.isArray(palette) || !Array.isArray(categories)) throw traceError('parse_error');
    var content = extractModelContent(result, apiKey);
    var data = parseModelJson(content);
    var entries = [];
    if (Array.isArray(data)) {
      entries = data;
    } else if (data && typeof data === 'object') {
      if (Array.isArray(data.assignments)) entries = data.assignments;
      else if (data.mapping && typeof data.mapping === 'object' && !Array.isArray(data.mapping)) {
        entries = Object.keys(data.mapping).map(function (color) { return { color: color, layer: data.mapping[color] }; });
      } else if (data.colors && typeof data.colors === 'object' && !Array.isArray(data.colors)) {
        entries = Object.keys(data.colors).map(function (color) { return { color: color, layer: data.colors[color] }; });
      } else {
        entries = Object.keys(data).map(function (color) { return { color: color, layer: data[color] }; });
      }
    } else {
      throw traceError('ai_mapping_invalid');
    }
    var paletteColors = new Set();
    for (var p = 0; p < palette.length; p += 1) {
      if (palette[p] && typeof palette[p].color === 'string') paletteColors.add(palette[p].color.toLowerCase());
    }
    var mapping = {};
    var kept = 0;
    for (var i = 0; i < entries.length; i += 1) {
      var entry = entries[i];
      var color = '';
      var layer = '';
      if (Array.isArray(entry)) {
        color = typeof entry[0] === 'string' ? entry[0] : '';
        layer = typeof entry[1] === 'string' ? entry[1] : '';
      } else if (entry && typeof entry === 'object') {
        color = typeof entry.color === 'string' ? entry.color : (typeof entry.hex === 'string' ? entry.hex : '');
        layer = typeof entry.layer === 'string' ? entry.layer : (typeof entry.category === 'string' ? entry.category : '');
      }
      color = color.trim().toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(color) || !paletteColors.has(color)) continue;
      var categoryId = matchRoadCategory(layer, categories);
      if (!categoryId) continue;
      if (!Object.prototype.hasOwnProperty.call(mapping, color)) kept += 1;
      mapping[color] = categoryId;
    }
    if (!kept) throw traceError('ai_mapping_invalid');
    return mapping;
  }

  function applyPaletteMapping(trace, mapping) {
    if (!trace || !Array.isArray(trace.assignments) || !mapping || typeof mapping !== 'object') return 0;
    var mapped = 0;
    for (var i = 0; i < trace.assignments.length; i += 1) {
      var assignment = trace.assignments[i];
      if (!assignment || typeof assignment.color !== 'string') continue;
      var category = mapping[assignment.color.toLowerCase()];
      if (typeof category === 'string' && category) {
        assignment.category = category;
        mapped += 1;
      }
    }
    return mapped;
  }

  function buildAiVisionBody(config, imageDataUrl, imageWidth, imageHeight, categories, locale) {
    var layers = [];
    if (Array.isArray(categories)) {
      layers = categories.map(function (category) { return { id: category.id, name: category.name }; });
    }
    var system = 'You extract road centerlines from raster map images for OFMP. Return only one valid JSON object and no markdown.';
    var userText = 'Trace all clearly visible roads in the attached image of size ' + imageWidth + ' x ' + imageHeight + ' pixels. ' +
      'Output format: {"roads":[{"name":"short road name","layer":"one id from the available road layers or an empty string","closed":false,"points":[[x,y],[x,y]]}]}. ' +
      'Coordinates must be normalized numbers from 0 to 1000 relative to the image: [0,0] is the top-left corner and [1000,1000] is the bottom-right corner. ' +
      'Return each road once as a continuous centerline. Do not return road surfaces, buildings, land parcels, labels or background colors. ' +
      'Use closed=true only for closed ring roads. Use at most 2000 points per road and at most 512 roads. ' +
      'Available road layers: ' + JSON.stringify(layers) + '. ' +
      (locale === 'en' ? 'Use concise English road names.' : 'Use concise road names in the user\'s language.') +
      ' If no road is visible, return {"roads":[]}. Return JSON only.';
    return JSON.stringify({
      model: config.model,
      stream: false,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ] }
      ]
    });
  }

  function buildAiMappingBody(config, palette, categories, locale) {
    var colors = [];
    if (Array.isArray(palette)) {
      for (var i = 0; i < palette.length; i += 1) {
        var entry = palette[i];
        if (!entry || !Array.isArray(entry.lines) || !entry.lines.length) continue;
        colors.push({ color: entry.color, roads: entry.lines.length, area: Math.round(entry.area || 0) });
      }
    }
    var layers = [];
    if (Array.isArray(categories)) {
      layers = categories.map(function (category) { return { id: category.id, name: category.name }; });
    }
    var system = 'You map colors extracted from a road map to the most appropriate available OFMP road layers. Return only one valid JSON object and no markdown.';
    var userText = 'Road colors extracted from the map: ' + JSON.stringify(colors) + '. ' +
      'Available road layers: ' + JSON.stringify(layers) + '. ' +
      'For every color choose exactly one layer id from the available road layers. ' +
      'Return {"assignments":[{"color":"#rrggbb","layer":"layer-id"}]}. ' +
      (locale === 'en' ? 'Return JSON only.' : 'Return JSON only. Use the layer ids exactly as given.');
    return JSON.stringify({
      model: config.model,
      stream: false,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userText }
      ]
    });
  }

  function describeError(error) {
    if (!error) return t('parseError');
    switch (error.code) {
      case 'invalid_max_colors': return t('invalidMaxColors');
      case 'invalid_filter': return t('invalidFilter');
      case 'invalid_simplify': return t('invalidSimplify');
      case 'invalid_max_edge': return t('invalidMaxEdge');
      case 'invalid_placement': return t('invalidPlacement');
      case 'png_only': return t('pngOnly');
      case 'png_signature': return t('pngSignature');
      case 'png_too_large': return t('pngTooLarge');
      case 'decode_failed': return t('decodeFailed');
      case 'parse_error': return t('parseError');
      case 'too_complex': return t('tooComplex');
      case 'too_many_objects': return t('tooManyObjects', { n: error.limit || MAX_BATCH_OBJECTS });
      case 'too_many_points': return t('tooManyPoints', { n: error.limit || MAX_BATCH_POINTS });
      case 'no_selection': return t('noSelection');
      case 'category_unavailable': return t('categoryUnavailable', { color: error.color || '', category: error.category || '' });
      case 'out_of_range': return t('coordsOutOfRange');
      case 'worker_failed': return t('workerError', { message: error.message && error.message !== 'worker_failed' ? error.message : t('workerFailed') });
      case 'worker_error': return t('workerError', { message: error.message || t('workerFailed') });
      case 'cancelled': return t('cancelled');
      case 'unsupported': return t('notSupported');
      case 'trace_empty': return t('traceEmpty');
      case 'ai_not_configured': return t('aiNotConfigured');
      case 'ai_unsupported': return t('aiUnsupported');
      case 'ai_config_invalid': return t('aiConfigInvalid', { reason: aiConfigReason(error.reason) });
      case 'ai_config_read': return t('aiConfigRead', { message: error.message || '' });
      case 'ai_http': return t('aiHttpError', { message: error.message || '' });
      case 'ai_provider': return t('aiProviderError', { message: error.message || '' });
      case 'ai_invalid_response': return t('aiInvalidResponse');
      case 'ai_empty_response': return t('aiEmptyResponse');
      case 'ai_no_roads': return t('aiNoRoads');
      case 'ai_too_many_roads': return t('aiTooManyRoads', { n: error.limit || MAX_AI_ROADS });
      case 'ai_too_many_points': return t('aiTooManyPoints');
      case 'ai_request_too_large': return t('aiRequestTooLarge');
      case 'ai_image_failed': return t('aiImageFailed');
      case 'ai_mapping_invalid': return t('aiMappingInvalid');
      case 'road_layer_unavailable': return t('roadLayerUnavailable', { road: error.road || '' });
      case 'no_ai_selection': return t('noAiSelection');
      default: return error.message ? String(error.message) : t('parseError');
    }
  }

  var api = {
    MAX_PNG_BYTES: MAX_PNG_BYTES,
    MAX_BATCH_OBJECTS: MAX_BATCH_OBJECTS,
    MAX_BATCH_POINTS: MAX_BATCH_POINTS,
    MAX_LINE_POINTS: MAX_LINE_POINTS,
    MAX_TRACE_LINES: MAX_TRACE_LINES,
    MAX_TRACE_POINTS: MAX_TRACE_POINTS,
    MAX_NAME_LENGTH: MAX_NAME_LENGTH,
    DEFAULT_OPTIONS: DEFAULT_OPTIONS,
    MAX_EDGE_CHOICES: MAX_EDGE_CHOICES,
    TRACE_ENGINE: TRACE_ENGINE,
    TEXTS: TEXTS,
    format: format,
    traceError: traceError,
    describeError: describeError,
    hasPngSignature: hasPngSignature,
    normalizeTraceOptions: normalizeTraceOptions,
    buildEngineOptions: buildEngineOptions,
    cleanLine: cleanLine,
    polylineLength: polylineLength,
    pointSegmentDistance: pointSegmentDistance,
    rdpOpen: rdpOpen,
    simplifyPolyline: simplifyPolyline,
    fitPolylineToBudget: fitPolylineToBudget,
    parseTraceResult: parseTraceResult,
    fitPlacement: fitPlacement,
    transformPolyline: transformPolyline,
    buildTraceName: buildTraceName,
    buildTraceFeatures: buildTraceFeatures,
    MAX_AI_ROADS: MAX_AI_ROADS,
    MAX_AI_IMAGE_CHARS: MAX_AI_IMAGE_CHARS,
    MAX_AI_REQUEST_BYTES: MAX_AI_REQUEST_BYTES,
    AI_REQUEST_TIMEOUT_MS: AI_REQUEST_TIMEOUT_MS,
    AI_CONFIG_REASONS: AI_CONFIG_REASONS,
    aiConfigReason: aiConfigReason,
    normalizeAiConfig: normalizeAiConfig,
    validateAiConfig: validateAiConfig,
    resolveAiEndpoint: resolveAiEndpoint,
    redactSecret: redactSecret,
    providerErrorMessage: providerErrorMessage,
    extractModelContent: extractModelContent,
    parseModelJson: parseModelJson,
    parseVisionResponse: parseVisionResponse,
    parseMappingResponse: parseMappingResponse,
    applyPaletteMapping: applyPaletteMapping,
    matchRoadCategory: matchRoadCategory,
    buildAiTraceName: buildAiTraceName,
    buildAiTraceFeatures: buildAiTraceFeatures,
    buildAiVisionBody: buildAiVisionBody,
    buildAiMappingBody: buildAiMappingBody
  };

  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
    return;
  }

  if (typeof ofmp === 'undefined' || typeof document === 'undefined' || typeof window === 'undefined') return;
  if (typeof ofmp.registerCommand !== 'function' || typeof ofmp.onCleanup !== 'function' ||
      !ofmp.drawing || typeof ofmp.drawing.context !== 'function' || typeof ofmp.drawing.addMany !== 'function') {
    throw new Error('The image trace plugin requires the drawing batch API of OFMP.');
  }
  if (typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL === 'undefined') {
    throw new Error('The image trace plugin requires Web Workers and Blob URLs.');
  }

  var ui = null;
  var disposed = false;
  var state = {
    open: false,
    busy: false,
    busyKind: null,
    source: null,
    trace: null,
    message: null,
    job: null,
    aiRequest: null,
    runSeq: 0,
    progress: { phase: '', fraction: 0 },
    paletteControls: [],
    aiRoadControls: [],
    lastFocus: null
  };

  function makeElement(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function i18nElement(tag, className, key) {
    var node = makeElement(tag, className, t(key));
    node.setAttribute('data-i18n', key);
    return node;
  }

  function makeButton(key, primary) {
    var button = i18nElement('button', 'ofmp-trace-button' + (primary ? ' primary' : ''), key);
    button.type = 'button';
    return button;
  }

  function makeField(labelKey, control) {
    var label = makeElement('label', 'ofmp-trace-field');
    label.appendChild(i18nElement('span', '', labelKey));
    label.appendChild(control);
    return label;
  }

  function getDrawingContext() {
    try {
      var context = ofmp.drawing.context();
      return context && typeof context === 'object' ? context : null;
    } catch (error) {
      return null;
    }
  }

  function roadCategories(context) {
    if (!context || !Array.isArray(context.categories)) return [];
    return context.categories.filter(function (category) {
      return category && category.geometry === 'line' && category.available === true && !category.text && category.group === '路网';
    });
  }

  function defaultRoadCategory(context) {
    var categories = roadCategories(context);
    if (!categories.length) return '';
    if (context && context.activeCategory) {
      for (var i = 0; i < categories.length; i += 1) {
        if (categories[i].id === context.activeCategory) return categories[i].id;
      }
    }
    var preferred = ['street', 'road', 'unclassified', 'service', 'living_street', 'residential', 'pedestrian', 'footway', 'path'];
    for (var p = 0; p < preferred.length; p += 1) {
      for (var k = 0; k < categories.length; k += 1) {
        if (categories[k].id === preferred[p]) return categories[k].id;
      }
    }
    return categories[0].id;
  }

  function readOptions() {
    return normalizeTraceOptions({
      maxColors: Number(ui.controls.maxColors.value),
      filterSpeckle: Number(ui.controls.filterSpeckle.value),
      simplify: Number(ui.controls.simplify.value),
      maxEdge: Number(ui.controls.maxEdge.value)
    });
  }

  function sameOptions(a, b) {
    return !!a && !!b && a.maxColors === b.maxColors && a.filterSpeckle === b.filterSpeckle &&
      a.simplify === b.simplify && a.maxEdge === b.maxEdge;
  }

  function formatInputNumber(value) {
    if (!Number.isFinite(value)) return '';
    var magnitude = Math.abs(value);
    if (magnitude !== 0 && magnitude < 0.001) return String(Number(value.toPrecision(6)));
    return String(Math.round(value * 10000) / 10000);
  }

  function setPlacementInputs(placement) {
    if (!ui || !placement) return;
    ui.widthInput.value = formatInputNumber(placement.width);
    ui.xInput.value = formatInputNumber(placement.x);
    ui.yInput.value = formatInputNumber(placement.y);
  }

  function buildUi() {
    if (ui) return;
    var layer = makeElement('div', 'ofmp-trace-layer');
    var scrim = makeElement('div', 'ofmp-trace-scrim');
    var drawer = makeElement('aside', 'ofmp-trace-drawer');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');
    drawer.setAttribute('aria-labelledby', 'ofmpTraceTitle');

    var head = makeElement('div', 'ofmp-trace-head');
    var title = i18nElement('h2', 'ofmp-trace-title', 'title');
    title.id = 'ofmpTraceTitle';
    var closeButton = makeElement('button', 'ofmp-trace-close', '×');
    closeButton.type = 'button';
    closeButton.setAttribute('data-i18n-aria', 'close');
    closeButton.setAttribute('aria-label', t('close'));
    head.appendChild(title);
    head.appendChild(closeButton);

    var body = makeElement('div', 'ofmp-trace-body');
    body.appendChild(i18nElement('p', 'ofmp-trace-desc', 'desc'));

    var fileSection = makeElement('div', 'ofmp-trace-section');
    var fileRow = makeElement('div', 'ofmp-trace-file-row');
    var fileButton = makeButton('chooseFile', false);
    var fileName = makeElement('span', 'ofmp-trace-file-name', t('noFile'));
    var fileInput = makeElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.png,image/png';
    fileInput.hidden = true;
    fileRow.appendChild(fileButton);
    fileRow.appendChild(fileName);
    fileRow.appendChild(fileInput);
    fileSection.appendChild(fileRow);
    body.appendChild(fileSection);

    var aiSection = makeElement('div', 'ofmp-trace-section');
    aiSection.appendChild(i18nElement('h3', 'ofmp-trace-section-title', 'aiTitle'));
    aiSection.appendChild(i18nElement('p', 'ofmp-trace-hint', 'aiHint'));
    var aiActions = makeElement('div', 'ofmp-trace-actions');
    var aiButton = makeElement('button', 'ofmp-trace-button primary', t('aiRun'));
    aiButton.type = 'button';
    aiActions.appendChild(aiButton);
    aiSection.appendChild(aiActions);
    aiSection.appendChild(i18nElement('p', 'ofmp-trace-hint ofmp-trace-ai-privacy', 'aiPrivacy'));
    body.appendChild(aiSection);

    var settingsSection = makeElement('div', 'ofmp-trace-section');
    settingsSection.appendChild(i18nElement('h3', 'ofmp-trace-section-title', 'settings'));
    var settingsGrid = makeElement('div', 'ofmp-trace-grid');

    var maxColors = makeElement('input');
    maxColors.type = 'number';
    maxColors.min = '2';
    maxColors.max = '32';
    maxColors.step = '1';
    maxColors.value = String(DEFAULT_OPTIONS.maxColors);
    settingsGrid.appendChild(makeField('maxColors', maxColors));

    var filterSpeckle = makeElement('input');
    filterSpeckle.type = 'number';
    filterSpeckle.min = '0';
    filterSpeckle.max = '16';
    filterSpeckle.step = '1';
    filterSpeckle.value = String(DEFAULT_OPTIONS.filterSpeckle);
    settingsGrid.appendChild(makeField('filterSpeckle', filterSpeckle));

    var simplify = makeElement('input');
    simplify.type = 'number';
    simplify.min = '0';
    simplify.max = '5';
    simplify.step = '0.1';
    simplify.value = String(DEFAULT_OPTIONS.simplify);
    settingsGrid.appendChild(makeField('simplify', simplify));

    var maxEdge = makeElement('select');
    MAX_EDGE_CHOICES.forEach(function (value) {
      var option = makeElement('option', '', String(value));
      option.value = String(value);
      maxEdge.appendChild(option);
    });
    maxEdge.value = String(DEFAULT_OPTIONS.maxEdge);
    settingsGrid.appendChild(makeField('maxEdge', maxEdge));
    settingsSection.appendChild(settingsGrid);

    var settingsActions = makeElement('div', 'ofmp-trace-actions');
    var traceButton = makeElement('button', 'ofmp-trace-button primary', t('trace'));
    traceButton.type = 'button';
    settingsActions.appendChild(traceButton);
    settingsSection.appendChild(settingsActions);

    var progress = makeElement('p', 'ofmp-trace-progress', '');
    progress.hidden = true;
    settingsSection.appendChild(progress);
    body.appendChild(settingsSection);

    var result = makeElement('div', 'ofmp-trace-result');
    result.hidden = true;
    result.style.display = 'flex';
    result.style.flexDirection = 'column';
    result.style.gap = '10px';
    var summary = makeElement('p', 'ofmp-trace-summary', '');
    var preview = makeElement('div', 'ofmp-trace-preview', '');
    result.appendChild(summary);
    result.appendChild(preview);

    var paletteSection = makeElement('div', 'ofmp-trace-section');
    var paletteHead = makeElement('div', 'ofmp-trace-actions');
    paletteHead.appendChild(i18nElement('h3', 'ofmp-trace-section-title', 'paletteTitle'));
    var refreshButton = makeButton('refreshLayers', false);
    paletteHead.appendChild(refreshButton);
    paletteSection.appendChild(paletteHead);
    paletteSection.appendChild(i18nElement('p', 'ofmp-trace-hint', 'paletteHint'));
    var paletteList = makeElement('div', 'ofmp-trace-palette');
    paletteSection.appendChild(paletteList);
    result.appendChild(paletteSection);

    var aiRoadsSection = makeElement('div', 'ofmp-trace-section');
    var aiRoadsHead = makeElement('div', 'ofmp-trace-actions');
    aiRoadsHead.appendChild(i18nElement('h3', 'ofmp-trace-section-title', 'aiRoadsTitle'));
    var aiRefreshButton = makeButton('refreshLayers', false);
    aiRoadsHead.appendChild(aiRefreshButton);
    aiRoadsSection.appendChild(aiRoadsHead);
    aiRoadsSection.appendChild(i18nElement('p', 'ofmp-trace-hint', 'aiRoadsHint'));
    var aiRoadList = makeElement('div', 'ofmp-trace-palette');
    aiRoadsSection.appendChild(aiRoadList);
    result.appendChild(aiRoadsSection);

    var placementSection = makeElement('div', 'ofmp-trace-section');
    placementSection.appendChild(i18nElement('h3', 'ofmp-trace-section-title', 'placement'));
    var placementGrid = makeElement('div', 'ofmp-trace-placement-grid');
    var widthInput = makeElement('input');
    widthInput.type = 'number';
    widthInput.step = 'any';
    placementGrid.appendChild(makeField('targetWidth', widthInput));
    var xInput = makeElement('input');
    xInput.type = 'number';
    xInput.step = 'any';
    placementGrid.appendChild(makeField('originX', xInput));
    var yInput = makeElement('input');
    yInput.type = 'number';
    yInput.step = 'any';
    placementGrid.appendChild(makeField('originY', yInput));
    placementSection.appendChild(placementGrid);
    var placementActions = makeElement('div', 'ofmp-trace-actions');
    var fitButton = makeButton('fitView', false);
    placementActions.appendChild(fitButton);
    placementSection.appendChild(placementActions);
    result.appendChild(placementSection);
    body.appendChild(result);

    var footer = makeElement('div', 'ofmp-trace-footer');
    var footerMessage = makeElement('p', 'ofmp-trace-message', '');
    footerMessage.hidden = true;
    var applyButton = makeElement('button', 'ofmp-trace-button primary', t('apply'));
    applyButton.type = 'button';
    footer.appendChild(footerMessage);
    footer.appendChild(applyButton);

    drawer.appendChild(head);
    drawer.appendChild(body);
    drawer.appendChild(footer);
    layer.appendChild(scrim);
    layer.appendChild(drawer);
    document.body.appendChild(layer);

    ui = {
      layer: layer,
      scrim: scrim,
      drawer: drawer,
      closeButton: closeButton,
      fileSection: fileSection,
      fileButton: fileButton,
      fileName: fileName,
      fileInput: fileInput,
      controls: { maxColors: maxColors, filterSpeckle: filterSpeckle, simplify: simplify, maxEdge: maxEdge },
      aiButton: aiButton,
      traceButton: traceButton,
      progress: progress,
      result: result,
      summary: summary,
      preview: preview,
      refreshButton: refreshButton,
      paletteSection: paletteSection,
      paletteList: paletteList,
      aiRoadsSection: aiRoadsSection,
      aiRefreshButton: aiRefreshButton,
      aiRoadList: aiRoadList,
      widthInput: widthInput,
      xInput: xInput,
      yInput: yInput,
      fitButton: fitButton,
      footerMessage: footerMessage,
      applyButton: applyButton
    };

    fileButton.addEventListener('click', function () {
      if (state.busy) return;
      fileInput.click();
    });
    fileInput.addEventListener('change', function () {
      var file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (file) void handleFile(file);
    });
    [maxColors, filterSpeckle, simplify, maxEdge].forEach(function (control) {
      control.addEventListener('change', onOptionChanged);
    });
    traceButton.addEventListener('click', function () { void startTrace(); });
    aiButton.addEventListener('click', function () { void startAiTrace(); });
    applyButton.addEventListener('click', function () { void startApply(); });
    fitButton.addEventListener('click', function () {
      if (state.busy || !state.trace) return;
      var context = getDrawingContext();
      var placement = fitPlacement(
        state.trace.width,
        state.trace.height,
        context && context.supported ? context.viewport : null,
        context && context.supported ? context.extent : null
      );
      state.trace.placement = placement;
      setPlacementInputs(placement);
      clearMessage();
    });
    refreshButton.addEventListener('click', function () {
      if (state.busy) return;
      renderPalette();
      syncControlStates();
    });
    aiRefreshButton.addEventListener('click', function () {
      if (state.busy) return;
      renderRoadList(state.trace);
      syncControlStates();
    });
    [widthInput, xInput, yInput].forEach(function (control) {
      control.addEventListener('input', onPlacementInput);
      control.addEventListener('change', onPlacementInput);
    });
    scrim.addEventListener('click', closeDrawer);
    closeButton.addEventListener('click', closeDrawer);
  }

  function onPlacementInput() {
    if (!ui || !state.trace) return;
    var width = Number(ui.widthInput.value);
    var x = Number(ui.xInput.value);
    var y = Number(ui.yInput.value);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(x) && Number.isFinite(y)) {
      state.trace.placement = { x: x, y: y, width: width, height: width * state.trace.height / state.trace.width };
    }
  }

  function onOptionChanged() {
    if (!ui || state.busy || !state.trace) return;
    try {
      var next = readOptions();
      if (!sameOptions(next, state.trace.options)) {
        clearTraceResult();
        clearMessage();
        syncControlStates();
      }
    } catch (error) {
      /* Keep the previous result; an error is shown when tracing starts. */
    }
  }

  function clearChildren(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function hasTraceContent(trace) {
    if (!trace) return false;
    if (trace.mode === 'ai') return Array.isArray(trace.roads) && trace.roads.length > 0;
    return Array.isArray(trace.palette) && trace.palette.length > 0;
  }

  function clearTraceResult() {
    state.trace = null;
    state.paletteControls = [];
    state.aiRoadControls = [];
    if (!ui) return;
    ui.result.hidden = true;
    clearChildren(ui.preview);
    clearChildren(ui.paletteList);
    clearChildren(ui.aiRoadList);
  }

  function clearMessage() {
    state.message = null;
    renderMessage();
  }

  function setNoticeKey(key, params) {
    state.message = { kind: 'notice', key: key, params: params || {} };
    renderMessage();
  }

  function setErrorKey(key, params) {
    state.message = { kind: 'error', key: key, params: params || {} };
    renderMessage();
  }

  function setError(error) {
    state.message = { kind: 'error', error: error };
    renderMessage();
  }

  function renderMessage() {
    if (!ui) return;
    var message = state.message;
    if (!message) {
      ui.footerMessage.hidden = true;
      ui.footerMessage.textContent = '';
      ui.footerMessage.className = 'ofmp-trace-message';
      return;
    }
    var text = '';
    if (message.key) text = t(message.key, message.params || {});
    else if (message.error) text = describeError(message.error);
    else text = String(message.text || '');
    ui.footerMessage.textContent = text;
    ui.footerMessage.className = 'ofmp-trace-message ' + (message.kind === 'error' ? 'error' : 'notice');
    ui.footerMessage.hidden = !text;
  }

  function renderFileName() {
    if (!ui) return;
    if (!state.source) {
      ui.fileName.textContent = t('noFile');
      return;
    }
    ui.fileName.textContent = t('fileInfo', { name: state.source.name, w: state.source.width, h: state.source.height });
  }

  function renderPreview(trace) {
    if (!ui) return;
    clearChildren(ui.preview);
    if (!trace) return;
    if (trace.mode === 'ai') {
      renderAiPreview(trace);
      return;
    }
    try {
      var namespace = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(namespace, 'svg');
      svg.setAttribute('viewBox', '0 0 ' + trace.width + ' ' + trace.height);
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      svg.setAttribute('aria-hidden', 'true');
      var assignmentByColor = new Map();
      for (var a = 0; a < trace.assignments.length; a += 1) assignmentByColor.set(trace.assignments[a].color, trace.assignments[a]);
      var strokeWidth = Math.max(1.5, Math.max(trace.width, trace.height) / 420);
      var drawn = 0;
      trace.palette.forEach(function (entry) {
        var choice = assignmentByColor.get(entry.color);
        if (!choice || !choice.include || !entry.lines.length) return;
        entry.lines.forEach(function (line) {
          if (!line.points.length) return;
          var d = '';
          for (var i = 0; i < line.points.length; i += 1) {
            d += (i === 0 ? 'M' : 'L') + roundTo(line.points[i].x, 2) + ' ' + roundTo(line.points[i].y, 2) + ' ';
          }
          if (line.closed) d += 'Z';
          var path = document.createElementNS(namespace, 'path');
          path.setAttribute('d', d);
          path.setAttribute('fill', 'none');
          path.setAttribute('stroke', entry.color);
          path.setAttribute('stroke-width', String(strokeWidth));
          path.setAttribute('stroke-linecap', 'round');
          path.setAttribute('stroke-linejoin', 'round');
          svg.appendChild(path);
          drawn += 1;
        });
      });
      if (drawn) ui.preview.appendChild(svg);
      else ui.preview.appendChild(makeElement('p', 'ofmp-trace-preview-hint', t('previewHint')));
    } catch (error) {
      ui.preview.textContent = t('parseError');
    }
  }

  var AI_PREVIEW_COLORS = ['#e45756', '#4c9be8', '#f2c14e', '#6fcf97', '#bb6bd9', '#f2994a', '#56ccf2', '#eb5757'];

  function renderAiPreview(trace) {
    try {
      var namespace = 'http://www.w3.org/2000/svg';
      var drawn = 0;
      var bitmap = document.createElementNS(namespace, 'svg');
      bitmap.setAttribute('viewBox', '0 0 ' + trace.width + ' ' + trace.height);
      bitmap.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      bitmap.setAttribute('aria-hidden', 'true');
      var strokeWidth = Math.max(1.5, Math.max(trace.width, trace.height) / 420);
      var roads = Array.isArray(trace.roads) ? trace.roads : [];
      for (var index = 0; index < roads.length; index += 1) {
        var road = roads[index];
        if (!road || !road.include || !Array.isArray(road.points) || !road.points.length) continue;
        var d = '';
        for (var p = 0; p < road.points.length; p += 1) {
          d += (p === 0 ? 'M' : 'L') + roundTo(road.points[p].x, 2) + ' ' + roundTo(road.points[p].y, 2) + ' ';
        }
        if (road.closed) d += 'Z';
        var path = document.createElementNS(namespace, 'path');
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', AI_PREVIEW_COLORS[index % AI_PREVIEW_COLORS.length]);
        path.setAttribute('stroke-width', String(strokeWidth));
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        bitmap.appendChild(path);
        drawn += 1;
      }
      if (drawn) ui.preview.appendChild(bitmap);
      else ui.preview.appendChild(makeElement('p', 'ofmp-trace-preview-hint', t('previewHint')));
    } catch (error) {
      ui.preview.textContent = t('parseError');
    }
  }

  function renderPalette() {
    if (!ui) return;
    clearChildren(ui.paletteList);
    state.paletteControls = [];
    var trace = state.trace;
    if (!trace || !trace.palette.length) return;
    var context = getDrawingContext();
    var categories = roadCategories(context);
    var availableIds = new Set(categories.map(function (category) { return category.id; }));
    var fallback = defaultRoadCategory(context);
    for (var index = 0; index < trace.assignments.length; index += 1) {
      var assignment = trace.assignments[index];
      if (!availableIds.has(assignment.category)) assignment.category = fallback;
    }
    if (!categories.length) {
      ui.paletteList.appendChild(makeElement('p', 'ofmp-trace-hint', t('noRoadLayer')));
    }
    var totalArea = trace.opaque > 0 ? trace.opaque : trace.width * trace.height;
    trace.palette.forEach(function (entry, colorIndex) {
      var choice = trace.assignments[colorIndex];
      var hasLines = entry.lines.length > 0;
      if (!hasLines) choice.include = false;
      var row = makeElement('div', 'ofmp-trace-color');
      var head = makeElement('label', 'ofmp-trace-color-head');
      var checkbox = makeElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = !!choice.include && hasLines;
      checkbox.disabled = !hasLines;
      checkbox.setAttribute('aria-label', t('draw') + ' ' + entry.color);
      checkbox.addEventListener('change', function () {
        choice.include = checkbox.checked;
        renderPreview(state.trace);
        clearMessage();
      });
      var swatch = makeElement('span', 'ofmp-trace-swatch');
      swatch.style.backgroundColor = entry.color;
      var meta = makeElement('span', 'ofmp-trace-color-meta');
      var hex = makeElement('strong', '', entry.color);
      var percent = totalArea > 0 ? Math.round(entry.area / totalArea * 100) : 0;
      var detail = makeElement('span', '', hasLines ? t('roadCount', { n: entry.lines.length }) + ' · ' + percent + '%' : t('noLines'));
      meta.appendChild(hex);
      meta.appendChild(detail);
      if (entry.background) meta.appendChild(makeElement('span', 'ofmp-trace-badge', t('backgroundBadge')));
      head.appendChild(checkbox);
      head.appendChild(swatch);
      head.appendChild(meta);

      var select = makeElement('select');
      select.setAttribute('aria-label', t('layerLabel') + ' ' + entry.color);
      var empty = makeElement('option', '', t('noCategory'));
      empty.value = '';
      select.appendChild(empty);
      categories.forEach(function (category) {
        var option = makeElement('option', '', category.name);
        option.value = category.id;
        select.appendChild(option);
      });
      select.value = availableIds.has(choice.category) ? choice.category : '';
      if (!availableIds.has(choice.category)) choice.category = '';
      select.disabled = !categories.length || !hasLines || state.busy;
      select.addEventListener('change', function () {
        choice.category = select.value;
        clearMessage();
      });
      row.appendChild(head);
      row.appendChild(select);
      ui.paletteList.appendChild(row);
      state.paletteControls.push({ checkbox: checkbox, select: select, hasLines: hasLines });
    });
  }

  function renderRoadList(trace) {
    if (!ui) return;
    clearChildren(ui.aiRoadList);
    state.aiRoadControls = [];
    if (!trace || trace.mode !== 'ai' || !Array.isArray(trace.roads) || !trace.roads.length) return;
    var context = getDrawingContext();
    var categories = roadCategories(context);
    var availableIds = new Set(categories.map(function (category) { return category.id; }));
    var fallback = defaultRoadCategory(context);
    for (var i = 0; i < trace.roads.length; i += 1) {
      if (!availableIds.has(trace.roads[i].category)) trace.roads[i].category = fallback;
    }
    if (!categories.length) {
      ui.aiRoadList.appendChild(makeElement('p', 'ofmp-trace-hint', t('noRoadLayer')));
    }
    trace.roads.forEach(function (road, index) {
      var name = road.name || t('aiRoadDefaultName', { n: index + 1 });
      var row = makeElement('div', 'ofmp-trace-color ofmp-trace-road');
      var head = makeElement('label', 'ofmp-trace-color-head');
      var checkbox = makeElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = !!road.include;
      checkbox.disabled = state.busy;
      checkbox.setAttribute('aria-label', t('draw') + ' ' + name);
      checkbox.addEventListener('change', function () {
        road.include = checkbox.checked;
        renderPreview(state.trace);
        clearMessage();
      });
      var swatch = makeElement('span', 'ofmp-trace-swatch');
      swatch.style.backgroundColor = AI_PREVIEW_COLORS[index % AI_PREVIEW_COLORS.length];
      var meta = makeElement('span', 'ofmp-trace-color-meta');
      var title = makeElement('strong', '', name);
      var detail = makeElement('span', '', t('roadPointCount', { n: road.points.length }) + (road.closed ? ' · ' + t('closedRoad') : ''));
      meta.appendChild(title);
      meta.appendChild(detail);
      head.appendChild(checkbox);
      head.appendChild(swatch);
      head.appendChild(meta);
      var select = makeElement('select');
      select.setAttribute('aria-label', t('layerLabel') + ' ' + name);
      var empty = makeElement('option', '', t('noCategory'));
      empty.value = '';
      select.appendChild(empty);
      categories.forEach(function (category) {
        var option = makeElement('option', '', category.name);
        option.value = category.id;
        select.appendChild(option);
      });
      select.value = availableIds.has(road.category) ? road.category : '';
      if (!availableIds.has(road.category)) road.category = '';
      select.disabled = !categories.length || state.busy;
      select.addEventListener('change', function () {
        road.category = select.value;
        clearMessage();
      });
      row.appendChild(head);
      row.appendChild(select);
      ui.aiRoadList.appendChild(row);
      state.aiRoadControls.push({ checkbox: checkbox, select: select });
    });
  }

  function renderResult() {
    if (!ui) return;
    var trace = state.trace;
    if (!hasTraceContent(trace)) {
      ui.result.hidden = true;
      clearChildren(ui.preview);
      clearChildren(ui.paletteList);
      clearChildren(ui.aiRoadList);
      state.paletteControls = [];
      state.aiRoadControls = [];
      return;
    }
    var aiMode = trace.mode === 'ai';
    ui.result.hidden = false;
    ui.paletteSection.hidden = aiMode;
    ui.aiRoadsSection.hidden = !aiMode;
    var roads = typeof trace.totalLines === 'number' ? trace.totalLines : 0;
    var info = t('resultInfo', {
      w: trace.width,
      h: trace.height,
      ow: trace.sourceWidth,
      oh: trace.sourceHeight
    });
    ui.summary.textContent = info + ' ' + (aiMode ? t('aiResultCount', { roads: roads }) : t('resultCount', { colors: trace.palette.length, roads: roads }));
    renderPreview(trace);
    if (aiMode) {
      clearChildren(ui.paletteList);
      state.paletteControls = [];
      renderRoadList(trace);
    } else {
      clearChildren(ui.aiRoadList);
      state.aiRoadControls = [];
      renderPalette();
    }
  }

  function syncControlStates() {
    if (!ui) return;
    var busy = state.busy;
    ui.fileButton.disabled = busy;
    ui.fileInput.disabled = busy;
    ui.controls.maxColors.disabled = busy;
    ui.controls.filterSpeckle.disabled = busy;
    ui.controls.simplify.disabled = busy;
    ui.controls.maxEdge.disabled = busy;
    ui.traceButton.disabled = busy || !state.source;
    ui.traceButton.textContent = busy && state.busyKind === 'trace' ? t('tracing') : t('trace');
    ui.aiButton.disabled = busy || !state.source;
    ui.aiButton.textContent = busy && state.busyKind === 'ai' ? t('aiRunning') : t('aiRun');
    ui.aiRefreshButton.disabled = busy;
    ui.widthInput.disabled = busy;
    ui.xInput.disabled = busy;
    ui.yInput.disabled = busy;
    ui.fitButton.disabled = busy || !state.trace;
    ui.refreshButton.disabled = busy;
    ui.applyButton.disabled = busy || !state.trace || !(state.trace.totalLines > 0);
    ui.applyButton.textContent = busy && state.busyKind === 'apply' ? t('applying') : t('apply');
    var tracing = busy && state.busyKind === 'trace';
    var aiBusy = busy && state.busyKind === 'ai';
    ui.progress.hidden = !tracing && !aiBusy;
    if (tracing) {
      var percent = Math.round(clamp(state.progress.fraction || 0, 0, 1) * 100);
      ui.progress.textContent = t('progress', { percent: percent });
    } else if (aiBusy) {
      ui.progress.textContent = t(state.progress.phase === 'mapping' ? 'aiMappingRunning' : 'aiRunning');
    }
    for (var i = 0; i < state.paletteControls.length; i += 1) {
      var control = state.paletteControls[i];
      control.checkbox.disabled = busy || !control.hasLines;
      if (control.select) control.select.disabled = busy || !control.hasLines || control.select.options.length <= 1;
    }
    for (var j = 0; j < state.aiRoadControls.length; j += 1) {
      var roadControl = state.aiRoadControls[j];
      roadControl.checkbox.disabled = busy;
      roadControl.select.disabled = busy || roadControl.select.options.length <= 1;
    }
    renderMessage();
  }

  function applyLocaleTexts() {
    if (!ui) return;
    var nodes = ui.layer.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i += 1) nodes[i].textContent = t(nodes[i].getAttribute('data-i18n'));
    var ariaNodes = ui.layer.querySelectorAll('[data-i18n-aria]');
    for (var k = 0; k < ariaNodes.length; k += 1) ariaNodes[k].setAttribute('aria-label', t(ariaNodes[k].getAttribute('data-i18n-aria')));
  }

  function openDrawer() {
    if (disposed) return;
    buildUi();
    if (!state.open) {
      state.open = true;
      state.lastFocus = document.activeElement;
      clearMessage();
      ui.layer.classList.add('open');
      applyLocaleTexts();
      renderFileName();
      renderResult();
      syncControlStates();
      try { ui.closeButton.focus(); } catch (error) { /* focus is best effort */ }
    } else {
      applyLocaleTexts();
      renderResult();
      syncControlStates();
    }
  }

  function closeDrawer() {
    if (!ui || !state.open) return;
    if (state.busy && (state.busyKind === 'trace' || state.busyKind === 'ai')) cancelActiveWork();
    state.open = false;
    ui.layer.classList.remove('open');
    syncControlStates();
    if (state.lastFocus && typeof state.lastFocus.focus === 'function') {
      try { state.lastFocus.focus(); } catch (error) { /* ignore */ }
    }
    state.lastFocus = null;
  }

  function onKeyDown(event) {
    if (!state.open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDrawer();
    }
  }

  function onLocaleChange() {
    if (!ui || disposed) return;
    applyLocaleTexts();
    renderFileName();
    renderResult();
    syncControlStates();
  }

  function downscaleSource(source, maxEdge) {
    var scale = Math.min(1, maxEdge / Math.max(source.width, source.height));
    var width = Math.max(1, Math.round(source.width * scale));
    var height = Math.max(1, Math.round(source.height * scale));
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw traceError('decode_failed');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(source.bitmap, 0, 0, width, height);
    var imageData = context.getImageData(0, 0, width, height);
    return {
      width: width,
      height: height,
      pixels: new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength)
    };
  }

  async function handleFile(file) {
    if (disposed) return;
    clearMessage();
    try {
      if (file.type !== 'image/png' && !/\.png$/i.test(file.name)) throw traceError('png_only');
      if (file.size > MAX_PNG_BYTES) throw traceError('png_too_large');
      var buffer = await file.arrayBuffer();
      if (disposed) return;
      if (!hasPngSignature(buffer)) throw traceError('png_signature');
      var bitmap;
      try {
        bitmap = await createImageBitmap(new Blob([buffer], { type: 'image/png' }));
      } catch (error) {
        throw traceError('decode_failed');
      }
      if (disposed) {
        if (bitmap && typeof bitmap.close === 'function') bitmap.close();
        return;
      }
      var oldSource = state.source;
      state.source = { name: file.name, width: bitmap.width, height: bitmap.height, bitmap: bitmap };
      if (oldSource && oldSource.bitmap && typeof oldSource.bitmap.close === 'function') {
        try { oldSource.bitmap.close(); } catch (error) { /* ignore */ }
      }
      clearTraceResult();
      clearMessage();
      renderFileName();
      syncControlStates();
    } catch (error) {
      setError(error);
      if (state.source == null || (error && error.code !== 'decode_failed' && error.code !== 'png_signature' && error.code !== 'png_too_large' && error.code !== 'png_only')) {
        /* Keep any existing source; the error is still shown. */
      }
    }
  }

  var nextJobId = 1;

  function cancelTraceJob() {
    var job = state.job;
    if (!job) return;
    state.job = null;
    try { job.worker.terminate(); } catch (error) { /* ignore */ }
    if (job.url) {
      try { URL.revokeObjectURL(job.url); } catch (error) { /* ignore */ }
    }
    try { job.reject(traceError('cancelled')); } catch (error) { /* ignore */ }
  }

  function runTraceWorker(raster, options) {
    return new Promise(function (resolve, reject) {
      cancelTraceJob();
      var url = null;
      var worker = null;
      try {
        var workerSource = TRACE_ENGINE && typeof TRACE_ENGINE.workerSource === 'string' ? TRACE_ENGINE.workerSource : '';
        if (!workerSource) throw new Error('The tracing worker is unavailable.');
        var blob = new Blob([workerSource], { type: 'text/javascript' });
        url = URL.createObjectURL(blob);
        worker = new Worker(url);
      } catch (error) {
        if (url) {
          try { URL.revokeObjectURL(url); } catch (cleanupError) { /* ignore */ }
        }
        reject(traceError('worker_failed', error && error.message ? String(error.message) : ''));
        return;
      }
      var id = nextJobId;
      nextJobId += 1;
      var job = { worker: worker, url: url, reject: reject, id: id };
      state.job = job;
      var settled = false;
      function finishJob() {
        if (state.job === job) state.job = null;
        try { worker.terminate(); } catch (error) { /* ignore */ }
        try { URL.revokeObjectURL(url); } catch (error) { /* ignore */ }
      }
      worker.onmessage = function (event) {
        if (state.job !== job || settled) return;
        var data = event && event.data;
        if (!data || data.id !== id) return;
        if (data.type === 'progress') {
          var fraction = Number(data.fraction);
          state.progress = {
            phase: typeof data.phase === 'string' ? data.phase : '',
            fraction: Number.isFinite(fraction) ? clamp(fraction, 0, 1) : 0
          };
          if (ui && state.busy) {
            ui.progress.textContent = t('progress', { percent: Math.round(state.progress.fraction * 100) });
          }
          return;
        }
        settled = true;
        if (data.type === 'success') {
          finishJob();
          resolve(data.result);
        } else {
          finishJob();
          var code = data.code === 'too_complex' ? 'too_complex' : 'worker_error';
          reject(traceError(code, data.error ? String(data.error) : ''));
        }
      };
      worker.onerror = function (event) {
        if (state.job !== job || settled) return;
        settled = true;
        finishJob();
        reject(traceError('worker_failed', event && event.message ? String(event.message) : ''));
      };
      worker.onmessageerror = function () {
        if (state.job !== job || settled) return;
        settled = true;
        finishJob();
        reject(traceError('worker_error', 'message deserialization failed'));
      };
      try {
        worker.postMessage({
          id: id,
          type: 'convert-pixels',
          pixels: raster.pixels,
          width: raster.width,
          height: raster.height,
          options: options,
          reportProgress: true
        });
      } catch (error) {
        if (state.job === job && !settled) {
          settled = true;
          finishJob();
          reject(traceError('worker_failed', error && error.message ? String(error.message) : ''));
        }
      }
    });
  }

  function cancelActiveWork() {
    state.runSeq += 1;
    var request = state.aiRequest;
    state.aiRequest = null;
    if (request && typeof request.abort === 'function') {
      try { request.abort(); } catch (error) { /* ignore */ }
    }
    cancelTraceJob();
    state.busy = false;
    state.busyKind = null;
    state.progress = { phase: '', fraction: 0 };
  }

  function utf8ByteLength(text) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(String(text)).length;
    return unescape(encodeURIComponent(String(text))).length;
  }

  function loadAiConfig() {
    if (!ofmp.aiConfig || typeof ofmp.aiConfig.get !== 'function' || !ofmp.http || typeof ofmp.http.request !== 'function') {
      return Promise.reject(traceError('ai_unsupported'));
    }
    return Promise.resolve()
      .then(function () { return ofmp.aiConfig.get(); })
      .catch(function (error) {
        if (error && error.code) throw error;
        throw traceError('ai_config_read', error && error.message ? String(error.message) : '');
      })
      .then(function (raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw traceError('ai_not_configured');
        var hasUrl = typeof raw.baseUrl === 'string' && raw.baseUrl.trim();
        var hasModel = typeof raw.model === 'string' && raw.model.trim();
        if (!hasUrl || !hasModel) throw traceError('ai_not_configured');
        return validateAiConfig(raw);
      });
  }

  function buildAiImagePayload(source, maxEdge) {
    try {
      var scale = Math.min(1, maxEdge / Math.max(source.width, source.height));
      var width = Math.max(1, Math.round(source.width * scale));
      var height = Math.max(1, Math.round(source.height * scale));
      for (var attempt = 0; attempt < 24; attempt += 1) {
        var canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        var context = canvas.getContext('2d');
        if (!context) throw new Error('2D canvas is unavailable.');
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, width, height);
        context.drawImage(source.bitmap, 0, 0, width, height);
        var url = canvas.toDataURL('image/png');
        if (typeof url === 'string' && url.indexOf('data:image/png;base64,') === 0 && url.length <= MAX_AI_IMAGE_CHARS) {
          return { dataUrl: url, width: width, height: height };
        }
        if (Math.max(width, height) <= 64) break;
        width = Math.max(1, Math.round(width * 0.8));
        height = Math.max(1, Math.round(height * 0.8));
      }
      throw new Error('The PNG could not be reduced below the AI size limit.');
    } catch (error) {
      throw traceError('ai_image_failed');
    }
  }

  function runAiRequest(config, body, run) {
    if (disposed || run !== state.runSeq) return Promise.reject(traceError('cancelled'));
    if (utf8ByteLength(body) > MAX_AI_REQUEST_BYTES) return Promise.reject(traceError('ai_request_too_large'));
    var url;
    try {
      url = resolveAiEndpoint(config.baseUrl);
    } catch (error) {
      return Promise.reject(error);
    }
    var headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
    if (config.apiKey) headers.Authorization = 'Bearer ' + config.apiKey;
    var pending;
    try {
      pending = Promise.resolve(ofmp.http.request({ url: url, method: 'POST', headers: headers, body: body, timeoutMs: AI_REQUEST_TIMEOUT_MS }));
    } catch (error) {
      return Promise.reject(traceError('ai_http', redactSecret(error && error.message ? String(error.message) : String(error), config.apiKey)));
    }
    state.aiRequest = pending;
    return pending.then(function (result) {
      if (state.aiRequest === pending) state.aiRequest = null;
      if (disposed || run !== state.runSeq) throw traceError('cancelled');
      return result;
    }, function (error) {
      if (state.aiRequest === pending) state.aiRequest = null;
      if (disposed || run !== state.runSeq) throw traceError('cancelled');
      if (error && error.code === 'cancelled') throw error;
      throw traceError('ai_http', redactSecret(error && error.message ? String(error.message) : String(error), config.apiKey));
    });
  }

  async function runLocalTrace(options, run) {
    var context = getDrawingContext();
    if (!context || !context.supported) throw traceError('notSupported');
    var raster = downscaleSource(state.source, options.maxEdge);
    var rawResult = await runTraceWorker(raster, buildEngineOptions(options));
    if (disposed || !ui || run !== state.runSeq) throw traceError('cancelled');
    var parsed = parseTraceResult(rawResult);
    if (!parsed.totalLines) throw traceError('trace_empty');
    var fallback = defaultRoadCategory(context);
    var assignments = parsed.palette.map(function (entry) {
      return { color: entry.color, include: !entry.background && entry.lines.length > 0, category: fallback };
    });
    var placement = fitPlacement(raster.width, raster.height, context.viewport, context.extent);
    return {
      trace: {
        mode: 'local',
        palette: parsed.palette,
        totalLines: parsed.totalLines,
        totalPoints: parsed.totalPoints,
        opaque: parsed.opaque,
        width: raster.width,
        height: raster.height,
        sourceWidth: state.source.width,
        sourceHeight: state.source.height,
        options: options,
        assignments: assignments,
        placement: placement
      }
    };
  }

  function aiConfigError(error) {
    return !!error && (error.code === 'ai_not_configured' || error.code === 'ai_unsupported' || error.code === 'ai_config_invalid' || error.code === 'ai_config_read');
  }

  async function startTrace() {
    if (disposed || !ui || state.busy) return;
    clearMessage();
    if (!state.source) {
      setErrorKey('needFile');
      return;
    }
    var options;
    try {
      options = readOptions();
    } catch (error) {
      setError(error);
      return;
    }
    var context = getDrawingContext();
    if (!context || !context.supported) {
      setErrorKey('notSupported');
      return;
    }
    var run = state.runSeq + 1;
    state.runSeq = run;
    clearTraceResult();
    state.busy = true;
    state.busyKind = 'trace';
    state.progress = { phase: '', fraction: 0 };
    syncControlStates();
    try {
      var local = await runLocalTrace(options, run);
      if (disposed || !ui || run !== state.runSeq) return;
      state.trace = local.trace;
      setPlacementInputs(local.trace.placement);
      renderResult();
      setNoticeKey('traceReady', { colors: local.trace.palette.length, roads: local.trace.totalLines });
    } catch (error) {
      if (disposed || !ui || run !== state.runSeq) return;
      if (!error || error.code !== 'cancelled') {
        clearTraceResult();
        if (error && error.code === 'trace_empty') setErrorKey('traceEmpty');
        else setError(error);
      }
    } finally {
      if (!disposed && ui && run === state.runSeq) {
        state.busy = false;
        state.busyKind = null;
        syncControlStates();
      }
    }
  }

  async function fallbackToLocalTrace(aiError, options, run, config) {
    var reason = describeError(aiError);
    state.busy = true;
    state.busyKind = 'trace';
    state.progress = { phase: '', fraction: 0 };
    syncControlStates();
    var local;
    try {
      local = await runLocalTrace(options, run);
    } catch (error2) {
      if (disposed || !ui || run !== state.runSeq) return;
      if (error2 && error2.code === 'cancelled') return;
      clearTraceResult();
      if (error2 && error2.code === 'trace_empty') setErrorKey('aiFallbackEmpty', { reason: reason });
      else setErrorKey('aiFallbackFailed', { reason: reason, local: describeError(error2) });
      return;
    }
    if (disposed || !ui || run !== state.runSeq) return;
    state.trace = local.trace;
    setPlacementInputs(local.trace.placement);
    renderResult();
    var mapped = false;
    var mapError = null;
    var context = getDrawingContext();
    var categories = roadCategories(context);
    if (config && categories.length) {
      state.busy = true;
      state.busyKind = 'ai';
      state.progress = { phase: 'mapping', fraction: 0 };
      syncControlStates();
      try {
        var body = buildAiMappingBody(config, local.trace.palette, categories, currentLocale());
        var response = await runAiRequest(config, body, run);
        if (disposed || !ui || run !== state.runSeq) return;
        var mapping = parseMappingResponse(response, local.trace.palette, categories, config.apiKey);
        applyPaletteMapping(local.trace, mapping);
        mapped = true;
      } catch (error3) {
        if (disposed || !ui || run !== state.runSeq) return;
        if (error3 && error3.code === 'cancelled') return;
        mapError = error3;
      }
    }
    renderResult();
    if (mapped && !mapError) setNoticeKey('aiFallbackMapped', { reason: reason });
    else if (mapError) setNoticeKey('aiFallbackMapFailed', { reason: reason, mapReason: describeError(mapError) });
    else setNoticeKey('aiFallback', { reason: reason });
  }

  async function startAiTrace() {
    if (disposed || !ui || state.busy) return;
    clearMessage();
    if (!state.source) {
      setErrorKey('needFile');
      return;
    }
    var options;
    try {
      options = readOptions();
    } catch (error) {
      setError(error);
      return;
    }
    var context = getDrawingContext();
    if (!context || !context.supported) {
      setErrorKey('notSupported');
      return;
    }
    var categories = roadCategories(context);
    if (!categories.length) {
      clearTraceResult();
      renderResult();
      syncControlStates();
      setErrorKey('noRoadLayer');
      return;
    }
    if (!ofmp.aiConfig || typeof ofmp.aiConfig.get !== 'function' || !ofmp.http || typeof ofmp.http.request !== 'function') {
      setErrorKey('aiUnsupported');
      return;
    }
    var run = state.runSeq + 1;
    state.runSeq = run;
    clearTraceResult();
    state.busy = true;
    state.busyKind = 'ai';
    state.progress = { phase: 'vision', fraction: 0 };
    syncControlStates();
    var config = null;
    try {
      config = await loadAiConfig();
      if (disposed || !ui || run !== state.runSeq) return;
      var payload = buildAiImagePayload(state.source, options.maxEdge);
      if (disposed || run !== state.runSeq) return;
      var body = buildAiVisionBody(config, payload.dataUrl, payload.width, payload.height, categories, currentLocale());
      var response = await runAiRequest(config, body, run);
      if (disposed || !ui || run !== state.runSeq) return;
      var parsed = parseVisionResponse(response, payload.width, payload.height, config.apiKey);
      var fallback = defaultRoadCategory(context);
      var roads = parsed.roads.map(function (road) {
        return {
          name: road.name,
          points: road.points,
          closed: road.closed,
          include: true,
          category: matchRoadCategory(road.layer, categories) || fallback
        };
      });
      var placement = fitPlacement(payload.width, payload.height, context.viewport, context.extent);
      state.trace = {
        mode: 'ai',
        width: payload.width,
        height: payload.height,
        sourceWidth: state.source.width,
        sourceHeight: state.source.height,
        options: options,
        roads: roads,
        placement: placement,
        totalLines: roads.length,
        totalPoints: parsed.totalPoints
      };
      setPlacementInputs(placement);
      renderResult();
      setNoticeKey('aiReady', { roads: roads.length });
    } catch (error) {
      if (disposed || !ui || run !== state.runSeq) return;
      if (error && error.code === 'cancelled') return;
      if (aiConfigError(error)) {
        clearTraceResult();
        setError(error);
        return;
      }
      await fallbackToLocalTrace(error, options, run, config);
    } finally {
      if (!disposed && ui && run === state.runSeq) {
        state.busy = false;
        state.busyKind = null;
        syncControlStates();
      }
    }
  }

  async function startApply() {
    if (disposed || !ui || state.busy) return;
    clearMessage();
    var trace = state.trace;
    if (!trace || !trace.totalLines || !hasTraceContent(trace)) {
      setErrorKey('needFile');
      return;
    }
    var context = getDrawingContext();
    if (!context || !context.supported) {
      setErrorKey('notSupported');
      return;
    }
    var categories = roadCategories(context);
    if (!categories.length) {
      renderResult();
      syncControlStates();
      setErrorKey('noRoadLayer');
      return;
    }
    var availableIds = new Set(categories.map(function (category) { return category.id; }));
    var fallback = defaultRoadCategory(context);
    if (trace.mode === 'ai') {
      for (var r = 0; r < trace.roads.length; r += 1) {
        if (!availableIds.has(trace.roads[r].category)) trace.roads[r].category = fallback;
      }
    } else {
      for (var i = 0; i < trace.assignments.length; i += 1) {
        if (!availableIds.has(trace.assignments[i].category)) trace.assignments[i].category = fallback;
      }
    }
    var width = Number(ui.widthInput.value);
    var x = Number(ui.xInput.value);
    var y = Number(ui.yInput.value);
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(x) || !Number.isFinite(y)) {
      setErrorKey('invalidPlacement');
      renderResult();
      syncControlStates();
      return;
    }
    var placement = { x: x, y: y, width: width, height: width * trace.height / trace.width };
    trace.placement = placement;
    var batch;
    try {
      batch = trace.mode === 'ai'
        ? buildAiTraceFeatures(trace.roads, placement, trace.width, trace.height, t('namePrefix'))
        : buildTraceFeatures(trace.palette, trace.assignments, placement, trace.width, trace.height, t('namePrefix'));
    } catch (error) {
      setError(error);
      renderResult();
      syncControlStates();
      return;
    }
    state.busy = true;
    state.busyKind = 'apply';
    syncControlStates();
    try {
      var result = await ofmp.drawing.addMany(batch.features);
      if (disposed) return;
      var count = result && typeof result.count === 'number' ? result.count : batch.features.length;
      setNoticeKey('applied', { n: count });
      try {
        if (typeof ofmp.notify === 'function') ofmp.notify(t('applied', { n: count }));
      } catch (error) { /* notification is best effort */ }
    } catch (error) {
      if (!disposed) setError(error);
    } finally {
      if (!disposed && ui) {
        state.busy = false;
        state.busyKind = null;
        syncControlStates();
      }
    }
  }

  ofmp.onCleanup(function () {
    disposed = true;
    cancelActiveWork();
    window.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('ofmp:localechange', onLocaleChange);
    if (state.source && state.source.bitmap && typeof state.source.bitmap.close === 'function') {
      try { state.source.bitmap.close(); } catch (error) { /* ignore */ }
    }
    if (ui && ui.layer && ui.layer.parentNode) ui.layer.parentNode.removeChild(ui.layer);
    ui = null;
    state.open = false;
    state.busy = false;
    state.busyKind = null;
    state.source = null;
    state.trace = null;
    state.message = null;
    state.job = null;
    state.aiRequest = null;
    state.paletteControls = [];
    state.aiRoadControls = [];
    state.lastFocus = null;
  });

  window.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('ofmp:localechange', onLocaleChange);
  ofmp.registerCommand({
    id: 'open',
    title: currentLocale() === 'en' ? 'Road Trace…' : '道路描摹…',
    description: currentLocale() === 'en'
      ? 'Trace a PNG map into road centerlines and map each color to a road layer.'
      : '把 PNG 地图按颜色提取道路中心线，并映射到道路图层。',
    run: function () { openDrawer(); }
  });
})();
