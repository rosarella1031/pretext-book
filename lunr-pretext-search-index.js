var ptx_lunr_search_style = "textbook";
var ptx_lunr_docs = [
{
  "id": "front-colophon",
  "level": "1",
  "url": "front-colophon.html",
  "type": "Colophon",
  "number": "",
  "title": "Colophon",
  "body": "  "
},
{
  "id": "sec-section-name",
  "level": "1",
  "url": "sec-section-name.html",
  "type": "Section",
  "number": "1.1",
  "title": "Section Title",
  "body": " Section Title  Text of section.  Imagine tracing the path of a single fluid particle as it moves through a pipe that narrows partway along its length. Because the fluid is incompressible, the same volume must pass every cross-section in a given time, so the particle speeds up exactly where the pipe narrows and slows down where it widens again.  Daniel Bernoulli noticed that this speeding up could not happen for free. A pressure difference must exist between the wide and narrow sections to provide the force that accelerates each parcel of fluid forward. Where the fluid moves fastest, the pressure pushing on it from behind is, on average, lowest.  This trade-off between speed and pressure is the heart of the equation that carries his name, and it explains phenomena as different as the lift on an airplane wing and the rustle of a shower curtain pulled inward by a running shower.  Consider a thin tube of flow bounded by streamlines, so that no fluid crosses its walls. Let a small parcel of fluid with cross-sectional area A , length Δx , and density ρ move from a region of pressure p₁ , height y₁ , and speed v₁ to a region with pressure p₂ , height y₂ , and speed v₂ .  "
},
{
  "id": "backmatter-2",
  "level": "1",
  "url": "backmatter-2.html",
  "type": "Colophon",
  "number": "",
  "title": "Colophon",
  "body": " This book was authored in PreTeXt .  "
}
]

var ptx_lunr_idx = lunr(function () {
  this.ref('id')
  this.field('title')
  this.field('body')
  this.metadataWhitelist = ['position']

  ptx_lunr_docs.forEach(function (doc) {
    this.add(doc)
  }, this)
})
