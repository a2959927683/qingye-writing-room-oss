param([Parameter(Mandatory)][string]$Target)
# Render the existing public/favicon.svg leaf at Windows icon sizes.
Add-Type -AssemblyName System.Drawing
$stream = [IO.File]::Create($Target)
$w = [IO.BinaryWriter]::new($stream)
$sizes = @(16,24,32,48,64,128,256)
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$pos = 6+16*$sizes.Count
$parts = @()
foreach ($size in $sizes) {
  $bitmap = [Drawing.Bitmap]::new($size,$size)
  $g = [Drawing.Graphics]::FromImage($bitmap)
  $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.ScaleTransform($size/64.0,$size/64.0)
  $path = [Drawing.Drawing2D.GraphicsPath]::new()
  $path.AddArc(0,0,32,32,180,90)
  $path.AddArc(32,0,32,32,270,90)
  $path.AddArc(32,32,32,32,0,90)
  $path.AddArc(0,32,32,32,90,90)
  $path.CloseFigure()
  $paper = [Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(232,240,226))
  $g.FillPath($paper,$path)
  $green = [Drawing.Pen]::new([Drawing.Color]::FromArgb(63,122,56),3.5)
  $green.StartCap = $green.EndCap = [Drawing.Drawing2D.LineCap]::Round
  $g.DrawBezier($green,16,48,16,30,29,17,50,15)
  $g.DrawBezier($green,50,15,48,37,35,50,17,50)
  $green.Width = 3
  $g.DrawBezier($green,16,48,21,38,29,30,40,25)
  $ms = [IO.MemoryStream]::new()
  $bitmap.Save($ms,[Drawing.Imaging.ImageFormat]::Png)
  $w.Write([byte]($size%256)); $w.Write([byte]($size%256)); $w.Write([uint16]0)
  $w.Write([uint16]1); $w.Write([uint16]32)
  $w.Write([int]$ms.Length); $w.Write([int]$pos)
  $pos += $ms.Length
  $parts += ,$ms.ToArray()
  $ms.Dispose();$path.Dispose();$green.Dispose();$paper.Dispose();$g.Dispose();$bitmap.Dispose()
}
foreach ($p in $parts){ $w.Write([byte[]]$p) }
$w.Dispose()
