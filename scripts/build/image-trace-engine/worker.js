'use strict';

// OFMP road centerline worker.
// Input: RGBA pixels plus a few trace options. Output: a color palette with
// skeletonized road centerlines per color. Everything here is plain
// JavaScript so the plugin needs no WebAssembly engine.

(function () {
  var MAX_TRACE_LINES = 4096;
  var MAX_TRACE_POINTS = 120000;
  var MAX_PIXELS = 16 * 1024 * 1024;
  var DEFAULT_OPTIONS = { maxColors: 12, filterSpeckle: 4, simplify: 0.5 };

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function roundTo(value, digits) {
    var factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
  }

  function workerError(code, message) {
    var error = new Error(message || code);
    error.code = code;
    return error;
  }

  function normalizeOptions(input) {
    var source = input && typeof input === 'object' ? input : {};
    var maxColors = source.maxColors === undefined ? DEFAULT_OPTIONS.maxColors : source.maxColors;
    var filterSpeckle = source.filterSpeckle === undefined ? DEFAULT_OPTIONS.filterSpeckle : source.filterSpeckle;
    var simplify = source.simplify === undefined ? DEFAULT_OPTIONS.simplify : source.simplify;
    if (typeof maxColors !== 'number' || !Number.isFinite(maxColors) || !Number.isInteger(maxColors) || maxColors < 2 || maxColors > 32) {
      throw workerError('invalid_options', 'maxColors');
    }
    if (typeof filterSpeckle !== 'number' || !Number.isFinite(filterSpeckle) || !Number.isInteger(filterSpeckle) || filterSpeckle < 0 || filterSpeckle > 16) {
      throw workerError('invalid_options', 'filterSpeckle');
    }
    if (typeof simplify !== 'number' || !Number.isFinite(simplify) || simplify < 0 || simplify > 5) {
      throw workerError('invalid_options', 'simplify');
    }
    return { maxColors: maxColors, filterSpeckle: filterSpeckle, simplify: simplify };
  }

  function byteHex(value) {
    var n = clamp(Math.round(value), 0, 255);
    return (n < 16 ? '0' : '') + n.toString(16);
  }

  function rgbHex(r, g, b) {
    return '#' + byteHex(r) + byteHex(g) + byteHex(b);
  }

  function dist2(a, b) {
    var dr = a.r - b.r;
    var dg = a.g - b.g;
    var db = a.b - b.b;
    return dr * dr + dg * dg + db * db;
  }

  function toError(value) {
    if (value instanceof Error) return value;
    if (value && typeof value === 'object' && typeof value.message === 'string') {
      var error = new Error(value.message);
      if (typeof value.code === 'string') error.code = value.code;
      return error;
    }
    return new Error(String(value));
  }

  function quantize(pixels, width, height, options) {
    var total = width * height;
    var counts = new Uint32Array(32768);
    var sumR = new Float64Array(32768);
    var sumG = new Float64Array(32768);
    var sumB = new Float64Array(32768);
    var opaque = 0;
    var i;
    var p;
    for (i = 0, p = 0; i < total; i += 1, p += 4) {
      if (pixels[p + 3] < 128) continue;
      var r = pixels[p];
      var g = pixels[p + 1];
      var b = pixels[p + 2];
      var key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      counts[key] += 1;
      sumR[key] += r;
      sumG[key] += g;
      sumB[key] += b;
      opaque += 1;
    }
    var labels = new Uint16Array(total);
    labels.fill(65535);
    if (!opaque) return { palette: [], labels: labels, opaque: 0 };

    var items = [];
    for (var bucket = 0; bucket < 32768; bucket += 1) {
      if (!counts[bucket]) continue;
      var count = counts[bucket];
      items.push({
        key: bucket,
        count: count,
        r: sumR[bucket] / count,
        g: sumG[bucket] / count,
        b: sumB[bucket] / count
      });
    }
    items.sort(function (a, b) {
      return b.count - a.count || a.key - b.key;
    });

    var reps;
    if (items.length <= options.maxColors) {
      reps = items.map(function (item) {
        return { r: Math.round(item.r), g: Math.round(item.g), b: Math.round(item.b) };
      });
    } else {
      reps = clusterItems(items, options.maxColors);
    }
    reps = dedupeReps(reps);
    if (!reps.length) {
      reps = [{ r: Math.round(items[0].r), g: Math.round(items[0].g), b: Math.round(items[0].b) }];
    }

    var bucketLabels = new Uint8Array(32768);
    bucketLabels.fill(255);
    for (var itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
      var item = items[itemIndex];
      var best = 0;
      var bestDistance = Infinity;
      for (var repIndex = 0; repIndex < reps.length; repIndex += 1) {
        var distance = dist2(item, reps[repIndex]);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = repIndex;
        }
      }
      bucketLabels[item.key] = best;
    }

    var areas = new Uint32Array(reps.length);
    for (i = 0, p = 0; i < total; i += 1, p += 4) {
      if (pixels[p + 3] < 128) continue;
      var labelKey = ((pixels[p] >> 3) << 10) | ((pixels[p + 1] >> 3) << 5) | (pixels[p + 2] >> 3);
      var label = bucketLabels[labelKey];
      labels[i] = label;
      areas[label] += 1;
    }

    var minArea = options.filterSpeckle > 0 ? Math.max(2, options.filterSpeckle * options.filterSpeckle) : 2;
    var keep = [];
    for (var c = 0; c < reps.length; c += 1) {
      if (areas[c] >= minArea) keep.push(c);
    }
    if (!keep.length) {
      var largest = 0;
      for (c = 1; c < reps.length; c += 1) {
        if (areas[c] > areas[largest]) largest = c;
      }
      keep = [largest];
    }

    if (keep.length < reps.length) {
      var keptReps = keep.map(function (index) { return reps[index]; });
      var keptBuckets = new Uint8Array(32768);
      keptBuckets.fill(255);
      for (itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        var entry = items[itemIndex];
        best = 0;
        bestDistance = Infinity;
        for (repIndex = 0; repIndex < keptReps.length; repIndex += 1) {
          distance = dist2(entry, keptReps[repIndex]);
          if (distance < bestDistance) {
            bestDistance = distance;
            best = repIndex;
          }
        }
        keptBuckets[entry.key] = best;
      }
      var keptAreas = new Uint32Array(keptReps.length);
      for (i = 0, p = 0; i < total; i += 1, p += 4) {
        if (pixels[p + 3] < 128) continue;
        var keptKey = ((pixels[p] >> 3) << 10) | ((pixels[p + 1] >> 3) << 5) | (pixels[p + 2] >> 3);
        var keptLabel = keptBuckets[keptKey];
        labels[i] = keptLabel;
        keptAreas[keptLabel] += 1;
      }
      reps = keptReps;
      areas = keptAreas;
    }

    var order = [];
    for (c = 0; c < reps.length; c += 1) order.push(c);
    order.sort(function (a, b) {
      return areas[b] - areas[a] || a - b;
    });
    var sortedReps = order.map(function (index) { return reps[index]; });
    var sortedAreas = order.map(function (index) { return areas[index]; });
    var remap = new Uint16Array(reps.length);
    for (var newIndex = 0; newIndex < order.length; newIndex += 1) remap[order[newIndex]] = newIndex;
    for (i = 0; i < total; i += 1) {
      if (labels[i] !== 65535) labels[i] = remap[labels[i]];
    }
    reps = sortedReps;
    areas = sortedAreas;

    var border = new Uint32Array(reps.length);
    var borderTotal = 0;
    function countBorder(x, y) {
      var label = labels[y * width + x];
      if (label === 65535) return;
      border[label] += 1;
      borderTotal += 1;
    }
    for (var x = 0; x < width; x += 1) {
      countBorder(x, 0);
      if (height > 1) countBorder(x, height - 1);
    }
    for (var y = 1; y < height - 1; y += 1) {
      countBorder(0, y);
      if (width > 1) countBorder(width - 1, y);
    }
    var background = -1;
    if (borderTotal > 0) {
      var bestBorder = 0;
      for (c = 1; c < reps.length; c += 1) {
        if (border[c] > border[bestBorder]) bestBorder = c;
      }
      if (border[bestBorder] * 2 >= borderTotal) background = bestBorder;
    }

    var palette = reps.map(function (rep, index) {
      return {
        r: rep.r,
        g: rep.g,
        b: rep.b,
        color: rgbHex(rep.r, rep.g, rep.b),
        area: areas[index],
        background: index === background,
        lines: []
      };
    });
    return { palette: palette, labels: labels, opaque: opaque };
  }

  function dedupeReps(reps) {
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < reps.length; i += 1) {
      var rep = reps[i];
      var r = clamp(Math.round(rep.r), 0, 255);
      var g = clamp(Math.round(rep.g), 0, 255);
      var b = clamp(Math.round(rep.b), 0, 255);
      var hex = rgbHex(r, g, b);
      if (seen[hex]) continue;
      seen[hex] = true;
      out.push({ r: r, g: g, b: b });
    }
    return out;
  }

  function clusterItems(items, colorCount) {
    var k = Math.min(colorCount, items.length);
    var centers = [];
    var bestDistances = new Float64Array(items.length);
    bestDistances.fill(Infinity);
    centers.push({ r: items[0].r, g: items[0].g, b: items[0].b });
    while (centers.length < k) {
      var last = centers[centers.length - 1];
      var pick = -1;
      var pickScore = -1;
      for (var i = 0; i < items.length; i += 1) {
        var distance = dist2(items[i], last);
        if (distance < bestDistances[i]) bestDistances[i] = distance;
        var score = bestDistances[i] * items[i].count;
        if (score > pickScore) {
          pickScore = score;
          pick = i;
        }
      }
      if (pick < 0 || pickScore <= 0) break;
      centers.push({ r: items[pick].r, g: items[pick].g, b: items[pick].b });
    }
    k = centers.length;
    var assignments = new Int32Array(items.length);
    var sumsR = new Float64Array(k);
    var sumsG = new Float64Array(k);
    var sumsB = new Float64Array(k);
    var weights = new Float64Array(k);
    for (var iteration = 0; iteration < 10; iteration += 1) {
      sumsR.fill(0);
      sumsG.fill(0);
      sumsB.fill(0);
      weights.fill(0);
      var j;
      for (j = 0; j < items.length; j += 1) {
        var item = items[j];
        var nearest = 0;
        var nearestDistance = Infinity;
        for (var c = 0; c < k; c += 1) {
          var d = dist2(item, centers[c]);
          if (d < nearestDistance) {
            nearestDistance = d;
            nearest = c;
          }
        }
        assignments[j] = nearest;
        sumsR[nearest] += item.r * item.count;
        sumsG[nearest] += item.g * item.count;
        sumsB[nearest] += item.b * item.count;
        weights[nearest] += item.count;
      }
      var moved = false;
      for (c = 0; c < k; c += 1) {
        if (weights[c] > 0) {
          var nr = sumsR[c] / weights[c];
          var ng = sumsG[c] / weights[c];
          var nb = sumsB[c] / weights[c];
          if (Math.abs(nr - centers[c].r) > 1e-6 || Math.abs(ng - centers[c].g) > 1e-6 || Math.abs(nb - centers[c].b) > 1e-6) {
            moved = true;
            centers[c] = { r: nr, g: ng, b: nb };
          }
        } else {
          var farthestItem = -1;
          var farthestScore = -1;
          for (j = 0; j < items.length; j += 1) {
            var scored = dist2(items[j], centers[assignments[j]]) * items[j].count;
            if (scored > farthestScore) {
              farthestScore = scored;
              farthestItem = j;
            }
          }
          if (farthestItem >= 0 && farthestScore > 0) {
            centers[c] = { r: items[farthestItem].r, g: items[farthestItem].g, b: items[farthestItem].b };
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
    for (j = 0; j < items.length; j += 1) {
      var nearestFinal = 0;
      var nearestFinalDistance = Infinity;
      for (c = 0; c < k; c += 1) {
        var finalDistance = dist2(items[j], centers[c]);
        if (finalDistance < nearestFinalDistance) {
          nearestFinalDistance = finalDistance;
          nearestFinal = c;
        }
      }
      assignments[j] = nearestFinal;
    }
    var bestItem = new Int32Array(k);
    bestItem.fill(-1);
    var bestCount = new Float64Array(k);
    for (j = 0; j < items.length; j += 1) {
      c = assignments[j];
      if (items[j].count > bestCount[c]) {
        bestCount[c] = items[j].count;
        bestItem[c] = j;
      }
    }
    var reps = [];
    for (c = 0; c < k; c += 1) {
      if (bestItem[c] >= 0) {
        var chosen = items[bestItem[c]];
        reps.push({ r: chosen.r, g: chosen.g, b: chosen.b });
      }
    }
    return reps.length ? reps : [{ r: items[0].r, g: items[0].g, b: items[0].b }];
  }

  function filterComponents(mask, bw, bh, minArea) {
    var total = bw * bh;
    var stack = new Int32Array(total);
    for (var p = 0; p < total; p += 1) {
      if (mask[p] !== 1) continue;
      var head = 0;
      var tail = 1;
      stack[0] = p;
      mask[p] = 2;
      while (head < tail) {
        var current = stack[head];
        head += 1;
        var cx = current % bw;
        var cy = (current / bw) | 0;
        for (var dy = -1; dy <= 1; dy += 1) {
          var ny = cy + dy;
          if (ny < 0 || ny >= bh) continue;
          for (var dx = -1; dx <= 1; dx += 1) {
            if (!dx && !dy) continue;
            var nx = cx + dx;
            if (nx < 0 || nx >= bw) continue;
            var next = ny * bw + nx;
            if (mask[next] !== 1) continue;
            mask[next] = 2;
            stack[tail] = next;
            tail += 1;
          }
        }
      }
      if (tail < minArea) {
        for (var k = 0; k < tail; k += 1) mask[stack[k]] = 0;
      }
    }
    for (p = 0; p < total; p += 1) {
      if (mask[p] === 2) mask[p] = 1;
    }
  }

  function isBoundaryPixel(p, mask, bw, bh) {
    var x = p % bw;
    var y = (p / bw) | 0;
    if (x === 0 || x === bw - 1 || y === 0 || y === bh - 1) return true;
    if (mask[p - bw - 1] === 0 || mask[p - bw] === 0 || mask[p - bw + 1] === 0) return true;
    if (mask[p - 1] === 0 || mask[p + 1] === 0) return true;
    if (mask[p + bw - 1] === 0 || mask[p + bw] === 0 || mask[p + bw + 1] === 0) return true;
    return false;
  }

  function zhangSuenRemovable(p, mask, bw, bh, sub) {
    var x = p % bw;
    var y = (p / bw) | 0;
    var n = y > 0 ? mask[p - bw] : 0;
    var s = y < bh - 1 ? mask[p + bw] : 0;
    var w = x > 0 ? mask[p - 1] : 0;
    var e = x < bw - 1 ? mask[p + 1] : 0;
    var nw = x > 0 && y > 0 ? mask[p - bw - 1] : 0;
    var ne = x < bw - 1 && y > 0 ? mask[p - bw + 1] : 0;
    var sw = x > 0 && y < bh - 1 ? mask[p + bw - 1] : 0;
    var se = x < bw - 1 && y < bh - 1 ? mask[p + bw + 1] : 0;
    var b = n + s + w + e + nw + ne + sw + se;
    if (b < 2 || b > 6) return false;
    var transitions = 0;
    if (n === 0 && ne === 1) transitions += 1;
    if (ne === 0 && e === 1) transitions += 1;
    if (e === 0 && se === 1) transitions += 1;
    if (se === 0 && s === 1) transitions += 1;
    if (s === 0 && sw === 1) transitions += 1;
    if (sw === 0 && w === 1) transitions += 1;
    if (w === 0 && nw === 1) transitions += 1;
    if (nw === 0 && n === 1) transitions += 1;
    if (transitions !== 1) return false;
    if (sub === 0) {
      return n * e * s === 0 && e * s * w === 0;
    }
    return n * e * w === 0 && n * s * w === 0;
  }

  function thinMask(mask, bw, bh) {
    var total = bw * bh;
    var frontier = [];
    for (var p = 0; p < total; p += 1) {
      if (mask[p] === 1 && isBoundaryPixel(p, mask, bw, bh)) frontier.push(p);
    }
    var marks = new Int32Array(total);
    var stamp = 0;
    while (frontier.length) {
      var removedAny = false;
      for (var sub = 0; sub < 2; sub += 1) {
        stamp += 1;
        var remove = [];
        for (var fi = 0; fi < frontier.length; fi += 1) {
          var candidate = frontier[fi];
          if (mask[candidate] !== 1) continue;
          if (zhangSuenRemovable(candidate, mask, bw, bh, sub)) remove.push(candidate);
        }
        if (!remove.length) continue;
        removedAny = true;
        var next = [];
        var i;
        for (i = 0; i < remove.length; i += 1) mask[remove[i]] = 0;
        for (i = 0; i < frontier.length; i += 1) {
          var remaining = frontier[i];
          if (mask[remaining] === 1 && marks[remaining] !== stamp) {
            marks[remaining] = stamp;
            next.push(remaining);
          }
        }
        for (i = 0; i < remove.length; i += 1) {
          var removed = remove[i];
          var rx = removed % bw;
          var ry = (removed / bw) | 0;
          for (var dy = -1; dy <= 1; dy += 1) {
            var ny = ry + dy;
            if (ny < 0 || ny >= bh) continue;
            for (var dx = -1; dx <= 1; dx += 1) {
              if (!dx && !dy) continue;
              var nx = rx + dx;
              if (nx < 0 || nx >= bw) continue;
              var neighbor = ny * bw + nx;
              if (mask[neighbor] !== 1 || marks[neighbor] === stamp) continue;
              marks[neighbor] = stamp;
              next.push(neighbor);
            }
          }
        }
        frontier = next;
      }
      if (!removedAny) break;
    }
  }

  function neighborOf(p, dir, mask, bw, bh) {
    var x = p % bw;
    var y = (p / bw) | 0;
    var q;
    switch (dir) {
      case 0:
        if (x >= bw - 1) return -1;
        q = p + 1;
        break;
      case 1:
        if (x >= bw - 1 || y <= 0) return -1;
        q = p - bw + 1;
        break;
      case 2:
        if (y <= 0) return -1;
        q = p - bw;
        break;
      case 3:
        if (x <= 0 || y <= 0) return -1;
        q = p - bw - 1;
        break;
      case 4:
        if (x <= 0) return -1;
        q = p - 1;
        break;
      case 5:
        if (x <= 0 || y >= bh - 1) return -1;
        q = p + bw - 1;
        break;
      case 6:
        if (y >= bh - 1) return -1;
        q = p + bw;
        break;
      default:
        if (x >= bw - 1 || y >= bh - 1) return -1;
        q = p + bw + 1;
        break;
    }
    return mask[q] === 1 ? q : -1;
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
    var n = points.length;
    if (n <= 2) return points.slice();
    var keep = new Uint8Array(n);
    keep[0] = 1;
    keep[n - 1] = 1;
    var stack = [[0, n - 1]];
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
    for (var k = 0; k < n; k += 1) {
      if (keep[k]) out.push(points[k]);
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

  function simplifyPolyline(points, epsilon, closed) {
    if (!Array.isArray(points) || points.length < 2) return points ? points.slice() : [];
    if (!(epsilon > 0)) return points.slice();
    if (closed) {
      if (points.length < 3) return points.slice();
      var open = points.concat([points[0]]);
      var simplified = rdpOpen(open, epsilon);
      if (simplified.length > 1 && simplified[0].x === simplified[simplified.length - 1].x && simplified[0].y === simplified[simplified.length - 1].y) {
        simplified.pop();
      }
      return simplified.length >= 3 ? simplified : points.slice();
    }
    return rdpOpen(points, epsilon);
  }

  function traceSkeleton(mask, bw, bh, minLength, epsilon) {
    var total = bw * bh;
    var degree = new Uint8Array(total);
    var p;
    var d;
    for (p = 0; p < total; p += 1) {
      if (mask[p] !== 1) continue;
      var count = 0;
      for (d = 0; d < 8; d += 1) {
        if (neighborOf(p, d, mask, bw, bh) >= 0) count += 1;
      }
      degree[p] = count;
    }
    var visited = new Uint8Array(total);
    var lines = [];
    function pointOf(index) {
      return { x: index % bw, y: (index / bw) | 0 };
    }
    function markEdge(index, dir) {
      visited[index] |= 1 << dir;
      var other = neighborOf(index, dir, mask, bw, bh);
      if (other >= 0) visited[other] |= 1 << ((dir + 4) & 7);
    }
    function addCandidate(path, closed) {
      if (path.length < 2) return;
      if (closed && path.length < 3) return;
      var length = polylineLength(path, closed);
      if (length < minLength) return;
      var simplified = simplifyPolyline(path, epsilon, closed);
      if (closed && simplified.length < 3) simplified = path.slice();
      if (!closed && simplified.length < 2) return;
      lines.push({ points: simplified, closed: closed, length: roundTo(length, 2) });
    }
    for (var y = 0; y < bh; y += 1) {
      for (var x = 0; x < bw; x += 1) {
        p = y * bw + x;
        if (mask[p] !== 1 || degree[p] === 2 || degree[p] === 0) continue;
        for (d = 0; d < 8; d += 1) {
          if (visited[p] & (1 << d)) continue;
          var q = neighborOf(p, d, mask, bw, bh);
          if (q < 0) continue;
          var path = [{ x: x, y: y }];
          markEdge(p, d);
          path.push(pointOf(q));
          var current = q;
          var guard = 0;
          while (degree[current] === 2 && guard < total + 4) {
            guard += 1;
            var next = -1;
            var nextDir = -1;
            for (var nd = 0; nd < 8; nd += 1) {
              if (visited[current] & (1 << nd)) continue;
              var nextPoint = neighborOf(current, nd, mask, bw, bh);
              if (nextPoint >= 0) {
                next = nextPoint;
                nextDir = nd;
                break;
              }
            }
            if (next < 0) break;
            markEdge(current, nextDir);
            path.push(pointOf(next));
            current = next;
            if (current === p) break;
          }
          var closed = false;
          if (current === p && path.length > 2) {
            var first = path[0];
            var last = path[path.length - 1];
            if (first.x === last.x && first.y === last.y) path.pop();
            closed = true;
          }
          addCandidate(path, closed);
        }
      }
    }
    for (p = 0; p < total; p += 1) {
      if (mask[p] !== 1 || degree[p] !== 2) continue;
      var startDir = -1;
      for (d = 0; d < 8; d += 1) {
        if (!(visited[p] & (1 << d)) && neighborOf(p, d, mask, bw, bh) >= 0) {
          startDir = d;
          break;
        }
      }
      if (startDir < 0) continue;
      var loop = [pointOf(p)];
      var loopCurrent = p;
      var loopGuard = 0;
      while (loopGuard < total + 4) {
        loopGuard += 1;
        var loopDir = -1;
        for (var ld = 0; ld < 8; ld += 1) {
          if (!(visited[loopCurrent] & (1 << ld)) && neighborOf(loopCurrent, ld, mask, bw, bh) >= 0) {
            loopDir = ld;
            break;
          }
        }
        if (loopDir < 0) break;
        var loopNext = neighborOf(loopCurrent, loopDir, mask, bw, bh);
        markEdge(loopCurrent, loopDir);
        loopCurrent = loopNext;
        if (loopCurrent === p) break;
        loop.push(pointOf(loopCurrent));
      }
      if (loopCurrent === p && loop.length >= 3) addCandidate(loop, true);
    }
    return lines;
  }

  function cleanupRadius(options) {
    if (!(options.filterSpeckle > 0)) return 0;
    return clamp(Math.floor(options.filterSpeckle / 2), 1, 4);
  }

  function openMask(mask, bw, bh, radius) {
    if (!(radius > 0)) return;
    var total = bw * bh;
    var original = mask;
    var eroded = new Uint8Array(total);
    var x;
    var y;
    var dx;
    var dy;
    for (y = 0; y < bh; y += 1) {
      for (x = 0; x < bw; x += 1) {
        var p = y * bw + x;
        if (original[p] !== 1) continue;
        var keep = true;
        for (dy = -radius; dy <= radius && keep; dy += 1) {
          var ny = y + dy;
          if (ny < 0 || ny >= bh) { keep = false; break; }
          for (dx = -radius; dx <= radius; dx += 1) {
            var nx = x + dx;
            if (nx < 0 || nx >= bw || original[ny * bw + nx] !== 1) { keep = false; break; }
          }
        }
        if (keep) eroded[p] = 1;
      }
    }
    var opened = new Uint8Array(total);
    for (y = 0; y < bh; y += 1) {
      for (x = 0; x < bw; x += 1) {
        if (eroded[y * bw + x] !== 1) continue;
        var y0 = Math.max(0, y - radius);
        var y1 = Math.min(bh - 1, y + radius);
        var x0 = Math.max(0, x - radius);
        var x1 = Math.min(bw - 1, x + radius);
        for (dy = y0; dy <= y1; dy += 1) {
          for (dx = x0; dx <= x1; dx += 1) opened[dy * bw + dx] = 1;
        }
      }
    }
    for (var q = 0; q < total; q += 1) mask[q] = opened[q] && original[q] ? 1 : 0;
  }

  function endpointDirection(points, atStart, reach) {
    var count = points.length;
    if (count < 2) return null;
    var endpoint = atStart ? points[0] : points[count - 1];
    var index = atStart ? 1 : count - 2;
    var step = atStart ? 1 : -1;
    var previous = endpoint;
    var travelled = 0;
    var anchor = endpoint;
    while (index >= 0 && index < count) {
      var point = points[index];
      var distance = Math.hypot(point.x - previous.x, point.y - previous.y);
      if (distance > 1e-9) {
        travelled += distance;
        previous = point;
        anchor = point;
        if (travelled >= reach) break;
      }
      index += step;
    }
    var dx = endpoint.x - anchor.x;
    var dy = endpoint.y - anchor.y;
    var length = Math.hypot(dx, dy);
    if (!(length > 1e-9)) return null;
    return { x: dx / length, y: dy / length };
  }

  function appendChain(target, source) {
    for (var i = 0; i < source.length; i += 1) {
      var point = source[i];
      if (target.length) {
        var last = target[target.length - 1];
        if (Math.abs(last.x - point.x) < 1e-9 && Math.abs(last.y - point.y) < 1e-9) continue;
      }
      target.push({ x: point.x, y: point.y });
    }
  }

  function findRoot(parent, index) {
    var root = index;
    while (parent[root] !== root) root = parent[root];
    while (parent[index] !== index) {
      var next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  }

  function lineCoverage(pointsA, closedA, pointsB, closedB, maxDistance) {
    var total = 0;
    var covered = 0;
    var step = Math.max(1, maxDistance / 2);
    function nearest(x, y) {
      var best = Infinity;
      for (var i = 1; i < pointsB.length; i += 1) {
        var distance = pointSegmentDistance(x, y, pointsB[i - 1].x, pointsB[i - 1].y, pointsB[i].x, pointsB[i].y);
        if (distance < best) best = distance;
      }
      if (closedB && pointsB.length > 2) {
        var last = pointsB[pointsB.length - 1];
        var closing = pointSegmentDistance(x, y, last.x, last.y, pointsB[0].x, pointsB[0].y);
        if (closing < best) best = closing;
      }
      return best;
    }
    function testSegment(ax, ay, bx, by) {
      var length = Math.hypot(bx - ax, by - ay);
      if (!(length > 1e-9)) {
        total += 1;
        if (nearest(ax, ay) <= maxDistance) covered += 1;
        return;
      }
      var count = Math.max(1, Math.ceil(length / step));
      for (var k = 0; k <= count; k += 1) {
        var ratio = k / count;
        total += 1;
        if (nearest(ax + (bx - ax) * ratio, ay + (by - ay) * ratio) <= maxDistance) covered += 1;
      }
    }
    for (var i = 1; i < pointsA.length; i += 1) {
      testSegment(pointsA[i - 1].x, pointsA[i - 1].y, pointsA[i].x, pointsA[i].y);
    }
    if (closedA && pointsA.length > 2) {
      testSegment(pointsA[pointsA.length - 1].x, pointsA[pointsA.length - 1].y, pointsA[0].x, pointsA[0].y);
    }
    return total ? covered / total : 0;
  }

  function polylineBox(points) {
    var box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (var i = 0; i < points.length; i += 1) {
      if (points[i].x < box.x0) box.x0 = points[i].x;
      if (points[i].y < box.y0) box.y0 = points[i].y;
      if (points[i].x > box.x1) box.x1 = points[i].x;
      if (points[i].y > box.y1) box.y1 = points[i].y;
    }
    return box;
  }

  function boxesNear(a, b, margin) {
    return !(a.x1 + margin < b.x0 || b.x1 + margin < a.x0 || a.y1 + margin < b.y0 || b.y1 + margin < a.y0);
  }

  function dedupeLines(lines, options) {
    if (lines.length < 2) return lines;
    var speckle = options.filterSpeckle;
    if (!(speckle > 0)) return lines;
    var maxDistance = Math.max(2, speckle * 1.5);
    var entries = [];
    for (var i = 0; i < lines.length; i += 1) {
      entries.push({ line: lines[i], index: i, box: polylineBox(lines[i].points) });
    }
    entries.sort(function (left, right) {
      return right.line.length - left.line.length || left.index - right.index;
    });
    var kept = [];
    var checks = 0;
    var maxChecks = 120000;
    for (var e = 0; e < entries.length; e += 1) {
      var candidate = entries[e];
      var dropCandidate = false;
      var dropKept = -1;
      if (checks < maxChecks) {
        for (var k = 0; k < kept.length; k += 1) {
          var other = kept[k];
          if (!boxesNear(candidate.box, other.box, maxDistance)) continue;
          checks += 1;
          if (checks > maxChecks) break;
          if (other.line.length < candidate.line.length * 0.85) continue;
          if (lineCoverage(candidate.line.points, candidate.line.closed, other.line.points, other.line.closed, maxDistance) < 0.75) continue;
          if (!candidate.line.closed && other.line.closed) {
            var reverse = lineCoverage(other.line.points, other.line.closed, candidate.line.points, candidate.line.closed, maxDistance);
            if (reverse >= 0.75) {
              dropKept = k;
              break;
            }
            if (candidate.line.length <= other.line.length * 0.85) {
              dropCandidate = true;
              break;
            }
            continue;
          }
          dropCandidate = true;
          break;
        }
      }
      if (dropKept >= 0) {
        kept.splice(dropKept, 1);
        kept.push(candidate);
      } else if (!dropCandidate) {
        kept.push(candidate);
      }
    }
    kept.sort(function (left, right) { return left.index - right.index; });
    return kept.map(function (entry) { return entry.line; });
  }

  function consolidateLines(lines, options) {
    var speckle = options.filterSpeckle;
    var minLength = speckle > 0 ? Math.max(4, speckle * 2) : 2;
    var open = [];
    var merged = [];
    var li;
    for (li = 0; li < lines.length; li += 1) {
      var line = lines[li];
      if (line.closed) {
        if (line.length >= minLength) merged.push({ points: line.points, closed: true, length: line.length });
      } else if (line.points.length >= 2) {
        open.push(line);
      }
    }
    if (!open.length) return dedupeLines(merged, options);
    var endpointCount = open.length * 2;
    var endpointX = new Float64Array(endpointCount);
    var endpointY = new Float64Array(endpointCount);
    var directionX = new Float64Array(endpointCount);
    var directionY = new Float64Array(endpointCount);
    var validDirection = new Uint8Array(endpointCount);
    var reach = Math.max(3, speckle);
    for (li = 0; li < open.length; li += 1) {
      var points = open[li].points;
      for (var side = 0; side < 2; side += 1) {
        var endpointIndex = li * 2 + side;
        var endpoint = side === 0 ? points[0] : points[points.length - 1];
        endpointX[endpointIndex] = endpoint.x;
        endpointY[endpointIndex] = endpoint.y;
        var direction = endpointDirection(points, side === 0, reach);
        if (direction) {
          directionX[endpointIndex] = direction.x;
          directionY[endpointIndex] = direction.y;
          validDirection[endpointIndex] = 1;
        }
      }
    }
    var parent = new Int32Array(endpointCount);
    var sizes = new Int32Array(endpointCount);
    var i;
    for (i = 0; i < endpointCount; i += 1) {
      parent[i] = i;
      sizes[i] = 1;
    }
    var cellSize = 5;
    var endpointRadiusSq = 25;
    var grid = Object.create(null);
    var cx;
    var cy;
    for (i = 0; i < endpointCount; i += 1) {
      cx = Math.floor(endpointX[i] / cellSize);
      cy = Math.floor(endpointY[i] / cellSize);
      var cell = cx + ':' + cy;
      if (!grid[cell]) grid[cell] = [];
      grid[cell].push(i);
    }
    function endpointDistanceSq(a, b) {
      var ax = endpointX[a] - endpointX[b];
      var ay = endpointY[a] - endpointY[b];
      return ax * ax + ay * ay;
    }
    for (i = 0; i < endpointCount; i += 1) {
      cx = Math.floor(endpointX[i] / cellSize);
      cy = Math.floor(endpointY[i] / cellSize);
      for (var oy = -1; oy <= 1; oy += 1) {
        for (var ox = -1; ox <= 1; ox += 1) {
          var bucket = grid[(cx + ox) + ':' + (cy + oy)];
          if (!bucket) continue;
          for (var bi = 0; bi < bucket.length; bi += 1) {
            var j = bucket[bi];
            if (j <= i) continue;
            if (((i / 2) | 0) === ((j / 2) | 0)) continue;
            if (endpointDistanceSq(i, j) > endpointRadiusSq) continue;
            var rootA = findRoot(parent, i);
            var rootB = findRoot(parent, j);
            if (rootA === rootB) continue;
            if (sizes[rootA] < sizes[rootB]) {
              var swap = rootA;
              rootA = rootB;
              rootB = swap;
            }
            parent[rootB] = rootA;
            sizes[rootA] += sizes[rootB];
          }
        }
      }
    }
    var junction = new Uint8Array(endpointCount);
    for (i = 0; i < endpointCount; i += 1) {
      if (sizes[findRoot(parent, i)] >= 2) junction[i] = 1;
    }
    var groups = Object.create(null);
    for (i = 0; i < endpointCount; i += 1) {
      var group = String(findRoot(parent, i));
      if (!groups[group]) groups[group] = [];
      groups[group].push(i);
    }
    var candidates = [];
    for (var groupName in groups) {
      if (!Object.prototype.hasOwnProperty.call(groups, groupName)) continue;
      var members = groups[groupName];
      if (members.length < 2) continue;
      for (var ga = 0; ga < members.length; ga += 1) {
        for (var gb = ga + 1; gb < members.length; gb += 1) {
          var a = members[ga];
          var b = members[gb];
          if (((a / 2) | 0) === ((b / 2) | 0)) continue;
          if (!validDirection[a] || !validDirection[b]) continue;
          var dot = directionX[a] * directionX[b] + directionY[a] * directionY[b];
          if (dot > 0.25) continue;
          candidates.push({ a: a, b: b, dot: dot, distance: endpointDistanceSq(a, b) });
        }
      }
    }
    candidates.sort(function (left, right) {
      return left.dot - right.dot || left.distance - right.distance || left.a - right.a || left.b - right.b;
    });
    var partners = [];
    for (li = 0; li < open.length; li += 1) partners.push([null, null]);
    var linked = new Uint8Array(endpointCount);
    for (i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      if (linked[candidate.a] || linked[candidate.b]) continue;
      linked[candidate.a] = 1;
      linked[candidate.b] = 1;
      var lineA = (candidate.a / 2) | 0;
      var sideA = candidate.a & 1;
      var lineB = (candidate.b / 2) | 0;
      var sideB = candidate.b & 1;
      partners[lineA][sideA] = { line: lineB, side: sideB };
      partners[lineB][sideB] = { line: lineA, side: sideA };
    }
    var visited = new Uint8Array(open.length);
    function addMerged(target, closed, startJunction, endJunction) {
      var cleaned = [];
      appendChain(cleaned, target);
      if (closed && cleaned.length > 2) {
        var first = cleaned[0];
        var last = cleaned[cleaned.length - 1];
        if (Math.hypot(first.x - last.x, first.y - last.y) <= 5) cleaned.pop();
      }
      if (cleaned.length < 2) return;
      if (closed && cleaned.length < 3) closed = false;
      var length = polylineLength(cleaned, closed);
      if (length < minLength) {
        if (closed || !startJunction || !endJunction || length < Math.max(2, speckle)) return;
      }
      var simplified = simplifyPolyline(cleaned, options.simplify, closed);
      if (closed && simplified.length < 3) simplified = cleaned.slice();
      if (!closed && simplified.length < 2) return;
      merged.push({ points: simplified, closed: closed, length: roundTo(length, 2) });
    }
    for (li = 0; li < open.length; li += 1) {
      if (visited[li]) continue;
      var firstSide;
      if (!partners[li][0]) firstSide = 0;
      else if (!partners[li][1]) firstSide = 1;
      else continue;
      var chain = [];
      var currentLine = li;
      var currentSide = firstSide;
      var startJunction = !!junction[li * 2 + firstSide];
      var endJunction = startJunction;
      while (true) {
        visited[currentLine] = 1;
        var oriented = currentSide === 0 ? open[currentLine].points : open[currentLine].points.slice().reverse();
        appendChain(chain, oriented);
        var exitSide = 1 - currentSide;
        endJunction = !!junction[currentLine * 2 + exitSide];
        var next = partners[currentLine][exitSide];
        if (!next || visited[next.line]) break;
        currentLine = next.line;
        currentSide = next.side;
      }
      addMerged(chain, false, startJunction, endJunction);
    }
    for (li = 0; li < open.length; li += 1) {
      if (visited[li]) continue;
      var loopChain = [];
      var loopLine = li;
      var loopSide = 0;
      while (true) {
        visited[loopLine] = 1;
        var loopPoints = loopSide === 0 ? open[loopLine].points : open[loopLine].points.slice().reverse();
        appendChain(loopChain, loopPoints);
        var loopExit = 1 - loopSide;
        var loopNext = partners[loopLine][loopExit];
        if (!loopNext || visited[loopNext.line]) {
          var closes = loopNext && loopNext.line === li && loopNext.side === 0;
          addMerged(loopChain, !!closes, true, true);
          break;
        }
        loopLine = loopNext.line;
        loopSide = loopNext.side;
      }
    }
    return dedupeLines(merged, options);
  }

  function traceColor(pixelIndices, start, end, width, height, options, progress) {
    var count = end - start;
    if (!count) {
      if (progress) progress();
      return { lines: [], area: 0 };
    }
    var minX = width;
    var minY = height;
    var maxX = -1;
    var maxY = -1;
    var i;
    for (i = start; i < end; i += 1) {
      var index = pixelIndices[i];
      var x = index % width;
      var y = (index / width) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    var bw = maxX - minX + 1;
    var bh = maxY - minY + 1;
    var mask = new Uint8Array(bw * bh);
    for (i = start; i < end; i += 1) {
      var pixel = pixelIndices[i];
      var px = pixel % width;
      var py = (pixel / width) | 0;
      mask[(py - minY) * bw + (px - minX)] = 1;
    }
    var minArea = options.filterSpeckle > 0 ? options.filterSpeckle * options.filterSpeckle : 1;
    if (minArea > 1) filterComponents(mask, bw, bh, minArea);
    var radius = cleanupRadius(options);
    if (radius > 0) {
      openMask(mask, bw, bh, radius);
      if (minArea > 1) filterComponents(mask, bw, bh, minArea);
    }
    var cleanArea = 0;
    for (i = 0; i < mask.length; i += 1) {
      if (mask[i] === 1) cleanArea += 1;
    }
    if (!cleanArea) {
      if (progress) progress();
      return { lines: [], area: 0 };
    }
    thinMask(mask, bw, bh);
    var minLength = options.filterSpeckle > 0 ? Math.max(2, options.filterSpeckle) : 2;
    var localLines = consolidateLines(traceSkeleton(mask, bw, bh, minLength, options.simplify), options);
    var lines = [];
    for (var lineIndex = 0; lineIndex < localLines.length; lineIndex += 1) {
      var line = localLines[lineIndex];
      var points = new Array(line.points.length);
      for (var pointIndex = 0; pointIndex < line.points.length; pointIndex += 1) {
        var point = line.points[pointIndex];
        points[pointIndex] = {
          x: roundTo(minX + point.x + 0.5, 3),
          y: roundTo(minY + point.y + 0.5, 3)
        };
      }
      lines.push({ points: points, closed: line.closed, length: line.length });
    }
    if (progress) progress();
    return { lines: lines, area: cleanArea };
  }

  function tracePalette(pixels, width, height, options, reportProgress) {
    var quantized = quantize(pixels, width, height, options);
    var palette = quantized.palette;
    var labels = quantized.labels;
    var k = palette.length;
    if (!k) return { palette: palette, opaque: 0 };
    var counts = new Uint32Array(k);
    var total = width * height;
    var i;
    for (i = 0; i < total; i += 1) {
      var label = labels[i];
      if (label !== 65535) counts[label] += 1;
    }
    var offsets = new Int32Array(k + 1);
    for (var c = 0; c < k; c += 1) offsets[c + 1] = offsets[c] + counts[c];
    var indices = new Int32Array(offsets[k]);
    var cursor = offsets.slice(0, k);
    for (i = 0; i < total; i += 1) {
      var pixelLabel = labels[i];
      if (pixelLabel === 65535) continue;
      indices[cursor[pixelLabel]] = i;
      cursor[pixelLabel] += 1;
    }
    var totalLines = 0;
    var totalPoints = 0;
    for (c = 0; c < k; c += 1) {
      palette[c].area = counts[c];
      if (palette[c].background) {
        palette[c].lines = [];
        reportProgress('skeleton', 0.2 + 0.78 * ((c + 1) / k));
        continue;
      }
      var traced = traceColor(indices, offsets[c], offsets[c + 1], width, height, options, function () {
        reportProgress('skeleton', 0.2 + 0.78 * ((c + 1) / k));
      });
      palette[c].area = traced.area;
      palette[c].lines = traced.lines;
      totalLines += traced.lines.length;
      for (var li = 0; li < traced.lines.length; li += 1) totalPoints += traced.lines[li].points.length;
      if (totalLines > MAX_TRACE_LINES || totalPoints > MAX_TRACE_POINTS) {
        throw workerError('too_complex', 'too_complex');
      }
    }
    var outputPalette = [];
    var keptOpaque = 0;
    for (c = 0; c < k; c += 1) {
      if (palette[c].background || palette[c].lines.length > 0) {
        outputPalette.push(palette[c]);
        keptOpaque += palette[c].area;
      }
    }
    return { palette: outputPalette, opaque: keptOpaque };
  }

  function post(message) {
    self.postMessage(message);
  }

  function makeProgress(id, enabled) {
    if (!enabled) return function () {};
    var lastPhase = '';
    var lastFraction = -1;
    return function (phase, fraction) {
      if (phase === lastPhase && fraction - lastFraction < 0.02) return;
      lastPhase = phase;
      lastFraction = fraction;
      post({ id: id, type: 'progress', phase: phase, fraction: clamp(fraction, 0, 1) });
    };
  }

  function handle(request) {
    if (!request || typeof request.id !== 'number') return;
    try {
      if (request.type !== 'convert-pixels') throw workerError('invalid_request', 'unsupported request');
      var width = request.width;
      var height = request.height;
      var pixels = request.pixels;
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width * height > MAX_PIXELS) {
        throw workerError('invalid_input', 'invalid image size');
      }
      if (!pixels || typeof pixels.length !== 'number' || pixels.length < width * height * 4) {
        throw workerError('invalid_input', 'invalid pixel buffer');
      }
      var options = normalizeOptions(request.options);
      var progress = makeProgress(request.id, request.reportProgress);
      progress('cluster', 0.02);
      var result = tracePalette(pixels, width, height, options, progress);
      post({
        id: request.id,
        type: 'success',
        result: {
          width: width,
          height: height,
          opaque: result.opaque,
          palette: result.palette
        }
      });
    } catch (error) {
      var normalized = toError(error);
      post({
        id: request.id,
        type: 'error',
        code: normalized.code || '',
        error: normalized.message || String(normalized)
      });
    }
  }

  self.onmessage = function (event) {
    handle(event && event.data);
  };
})();
